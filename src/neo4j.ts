import neo4j, { type Driver } from "neo4j-driver";
import type { Neo4jConfig } from "./config.ts";
import type { GitHistory } from "./git.ts";
import type { Graph, GraphNode } from "./graph.ts";

// Neo4j projection of the index. The JSON index is the source of truth; Neo4j is a
// disposable, query-optimized copy that is reloaded per repository (delete + bulk create),
// so it can never drift from the index through partial updates.

export type Row = Record<string, unknown>;
export type ReadOptions = { timeoutMs?: number; maxRows?: number };

/** Minimal database surface, so tests can inject a fake and production uses the driver. */
export interface Db {
  /** Write in a managed transaction. */
  write(query: string, params?: Row): Promise<void>;
  /** Auto-commit query (needed for CALL … IN TRANSACTIONS). */
  autoCommit(query: string, params?: Row): Promise<void>;
  /** Read in a READ-mode transaction: the server rejects any write inside it. */
  read(query: string, params?: Row, options?: ReadOptions): Promise<Row[]>;
  close(): Promise<void>;
}

export const DEFAULT_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_ROWS = 500;
export const BATCH = 5000;

/** Converts driver values (nodes, relationships, paths, temporals) to plain JSON-able data. */
export function toPlain(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map(toPlain);
  if (neo4j.isInt(value)) return (value as { toNumber(): number }).toNumber();
  if (typeof value !== "object") return value;
  const v = value as Record<string, unknown>;
  if (neo4j.isNode(value as never)) {
    return { labels: v.labels, properties: toPlain(v.properties) };
  }
  if (neo4j.isRelationship(value as never)) {
    return { type: v.type, properties: toPlain(v.properties) };
  }
  if (neo4j.isPath(value as never)) {
    return (v.segments as { start: unknown; relationship: unknown; end: unknown }[]).map((s) => ({
      start: toPlain(s.start),
      relationship: toPlain(s.relationship),
      end: toPlain(s.end),
    }));
  }
  if (
    neo4j.isDate(value as never) ||
    neo4j.isDateTime(value as never) ||
    neo4j.isLocalDateTime(value as never) ||
    neo4j.isTime(value as never) ||
    neo4j.isLocalTime(value as never) ||
    neo4j.isDuration(value as never) ||
    neo4j.isPoint(value as never)
  ) {
    return String(value);
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = toPlain(x);
  return out;
}

export function openDb(config: Neo4jConfig, driverFactory: typeof neo4j.driver = neo4j.driver): Db {
  const driver: Driver = driverFactory(config.uri, neo4j.auth.basic(config.user, config.password), {
    disableLosslessIntegers: true,
    maxConnectionPoolSize: 8,
    connectionTimeout: 5000,
    userAgent: "codegraph-hardened",
  });
  const database = config.database;
  return {
    async write(query, params = {}) {
      await driver.executeQuery(query, params, { database });
    },
    async autoCommit(query, params = {}) {
      const session = driver.session({ database });
      try {
        await session.run(query, params);
      } finally {
        await session.close();
      }
    },
    async read(query, params = {}, options = {}) {
      const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
      const session = driver.session({ database, defaultAccessMode: neo4j.session.READ, fetchSize: maxRows });
      try {
        const result = await session.executeRead((tx) => tx.run(query, params), {
          timeout: options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS,
        });
        return result.records.slice(0, maxRows).map((r) => toPlain(r.toObject()) as Row);
      } finally {
        await session.close();
      }
    },
    async close() {
      await driver.close();
    },
  };
}

// --- Projection -------------------------------------------------------------------

const NODE_LABELS = new Set([
  "Folder",
  "File",
  "Function",
  "Method",
  "Class",
  "Interface",
  "Type",
  "Enum",
  "Namespace",
]);

/** Index link type → relationship type. Unknown types become UPPER_SNAKE_CASE (as load.py did). */
const REL_TYPES: Record<string, string> = {
  Call: "CALLS",
  Reference: "REFERENCES",
  Inheritance: "EXTENDS",
  Implementation: "IMPLEMENTS",
  Override: "OVERRIDES",
  Import: "IMPORTS",
  ImportSource: "IMPORTS_FROM",
};

export function relType(type: string | undefined): string {
  if (type && REL_TYPES[type]) return REL_TYPES[type];
  const s = String(type ?? "")
    .replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_")
    .replace(/[^0-9A-Za-z_]/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  if (!s) return "RELATED_TO";
  return /^\d/.test(s) ? `_${s}` : s;
}

export function nodeLabel(type: string | undefined): string {
  return type && NODE_LABELS.has(type) ? type : "Entity";
}

const MODULE_CONTAINERS = new Set(["src", "lib", "app", "apps", "packages", "libs", "services", "modules"]);

/** Coarse module of a repo-relative path: first segment, or first two under src/, packages/, … */
export function moduleOf(rel: string): string {
  const parts = rel.split("/");
  if (parts.length <= 1) return ".";
  if (MODULE_CONTAINERS.has(parts[0]) && parts.length > 2) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function isScalarList(v: unknown): v is (string | number | boolean)[] {
  return Array.isArray(v) && v.every(isScalar) && new Set(v.map((x) => typeof x)).size <= 1;
}

/** Flat Neo4j properties for one index node (scalars and homogeneous lists only, never source). */
export function nodeProperties(n: GraphNode, repo: string, fileName: string | undefined): Row {
  const props: Row = { id: n.id, repo, kind: n.type ?? "Unknown", name: n.name ?? "" };
  const isFileLike = n.type === "File" || n.type === "Folder";
  const file = n.type === "File" ? n.name : fileName;
  if (file !== undefined) {
    props.file = file;
    props.module = moduleOf(file);
  } else if (n.type === "Folder" && n.name !== undefined) {
    props.module = moduleOf(`${n.name}/x`);
  }
  if (!isFileLike) props.qname = n.name ?? "";
  for (const [k, v] of Object.entries(n.data ?? {})) {
    if (k === "children" || k === "content") continue;
    if (isScalar(v) || isScalarList(v)) props[k] = v;
  }
  return props;
}

function* chunks<T>(xs: T[], n = BATCH): Generator<T[]> {
  for (let i = 0; i < xs.length; i += n) yield xs.slice(i, i + n);
}

export const SCHEMA_STATEMENTS = [
  "CREATE CONSTRAINT codegraph_node_id IF NOT EXISTS FOR (n:CodeNode) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT codegraph_repo_id IF NOT EXISTS FOR (r:CodeRepo) REQUIRE r.id IS UNIQUE",
  "CREATE INDEX codegraph_node_repo IF NOT EXISTS FOR (n:CodeNode) ON (n.repo)",
  "CREATE INDEX codegraph_node_name IF NOT EXISTS FOR (n:CodeNode) ON (n.name)",
  "CREATE INDEX codegraph_node_qname IF NOT EXISTS FOR (n:CodeNode) ON (n.qname)",
  "CREATE INDEX codegraph_node_file IF NOT EXISTS FOR (n:CodeNode) ON (n.file)",
];

export type ProjectionStats = { nodes: number; relationships: Record<string, number> };

/**
 * Replaces everything stored for `repo` with `graph` (+ optional git history).
 * Readers running during the reload may see a partial graph for a few seconds.
 */
export async function loadProjection(
  db: Db,
  graph: Graph & { path?: string; generator?: string; stats?: unknown },
  repo: string,
  history?: GitHistory,
): Promise<ProjectionStats> {
  for (const q of SCHEMA_STATEMENTS) await db.write(q);
  await db.autoCommit(
    "MATCH (n:CodeNode {repo: $repo}) CALL { WITH n DETACH DELETE n } IN TRANSACTIONS OF 10000 ROWS",
    { repo },
  );

  const nodes = graph.nodes.filter((n) => n?.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const fileIdByName = new Map<string, string>();
  for (const n of nodes) if (n.type === "File" && n.name) fileIdByName.set(n.name, n.id);

  // Nodes, grouped by label (labels cannot be parameters).
  const byLabel = new Map<string, Row[]>();
  for (const n of nodes) {
    const fileNode = n.file_id ? byId.get(n.file_id) : undefined;
    const props = nodeProperties(n, repo, fileNode?.name);
    // Entities inherit the test flag of their file, so queries can tell test code apart.
    if (fileNode?.data?.isTest !== undefined && props.isTest === undefined) props.isTest = fileNode.data.isTest;
    if (n.type === "File" && history && n.name) {
      const h = history.files.get(n.name);
      props.commits = h?.commits ?? 0;
      props.churn = h?.churn ?? 0;
      props.authors = h?.authors ?? 0;
      if (h?.lastChange) props.lastChange = h.lastChange;
    }
    const label = nodeLabel(n.type);
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label)?.push(props);
  }
  for (const [label, rows] of [...byLabel].sort()) {
    for (const c of chunks(rows)) {
      await db.write(`UNWIND $rows AS r CREATE (n:CodeNode:\`${label}\`) SET n = r`, { rows: c });
    }
  }

  // Relationships.
  const rels = new Map<string, Row[]>();
  const addRel = (type: string, s: string, t: string, p: Row = {}) => {
    if (!byId.has(s) || !byId.has(t)) return;
    if (!rels.has(type)) rels.set(type, []);
    rels.get(type)?.push({ s, t, p });
  };
  for (const n of nodes) {
    if (n.parent_id && n.parent_id !== n.id) addRel("CONTAINS", n.parent_id, n.id);
  }
  for (const l of graph.links) {
    if (!l) continue;
    const p: Row = {};
    for (const [k, v] of Object.entries((l.data as Row | undefined) ?? {})) if (isScalar(v)) p[k] = v;
    addRel(relType(l.type), l.source_id, l.target_id, p);
  }
  for (const c of history?.coChanges ?? []) {
    const a = fileIdByName.get(c.a);
    const b = fileIdByName.get(c.b);
    if (a && b) addRel("CO_CHANGES", a, b, { count: c.count });
  }
  const relCounts: Record<string, number> = {};
  for (const [type, rows] of [...rels].sort()) {
    relCounts[type] = rows.length;
    for (const c of chunks(rows)) {
      await db.write(
        `UNWIND $rows AS r MATCH (a:CodeNode {id: r.s}) MATCH (b:CodeNode {id: r.t}) CREATE (a)-[e:\`${type}\`]->(b) SET e = r.p`,
        { rows: c },
      );
    }
  }

  const roots = nodes.filter((n) => !n.parent_id || !byId.has(n.parent_id)).map((n) => n.id);
  await db.write(
    "MERGE (r:CodeRepo {id: $repo}) SET r.path = $path, r.head = $head, r.generator = $generator, " +
      "r.loadedAt = datetime(), r.stats = $stats " +
      "WITH r OPTIONAL MATCH (r)-[old:CONTAINS]->() DELETE old " +
      "WITH DISTINCT r UNWIND $roots AS id MATCH (n:CodeNode {id: id}) MERGE (r)-[:CONTAINS]->(n)",
    {
      repo,
      path: graph.path ?? null,
      head: history?.head ?? null,
      generator: graph.generator ?? "external-binary",
      stats: JSON.stringify(graph.stats ?? {}),
      roots,
    },
  );
  return { nodes: nodes.length, relationships: relCounts };
}
