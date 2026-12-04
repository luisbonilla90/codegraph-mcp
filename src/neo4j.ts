import neo4j, { type Driver } from "neo4j-driver";
import type { Neo4jConfig } from "./config.ts";
import { type Projection, type Row, chunks, groupBy } from "./projection.ts";
import { assertSafeReadQuery } from "./query-guard.ts";
import {
  CODE_EDGES,
  type Direction,
  type EntityRow,
  type GraphStore,
  type Neighbor,
  type ReadOptions,
} from "./store.ts";

// Neo4j backend of the graph store. Neo4j holds a disposable, query-optimized copy of the
// JSON index, reloaded per repository (delete + bulk create), so it can never drift from the
// index through partial updates.

/** Minimal driver surface used by the store, so tests can inject a fake. */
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
        // Stream and stop at maxRows: a huge result never gets buffered in this process.
        return await session.executeRead(
          async (tx) => {
            const rows: Row[] = [];
            for await (const r of tx.run(query, params)) {
              if (rows.length >= maxRows) break;
              rows.push(toPlain(r.toObject()) as Row);
            }
            return rows;
          },
          { timeout: options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS },
        );
      } finally {
        await session.close();
      }
    },
    async close() {
      await driver.close();
    },
  };
}

// --- Store ---------------------------------------------------------------------------

export const SCHEMA_STATEMENTS = [
  "CREATE CONSTRAINT codegraph_node_id IF NOT EXISTS FOR (n:CodeNode) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT codegraph_repo_id IF NOT EXISTS FOR (r:CodeRepo) REQUIRE r.id IS UNIQUE",
  "CREATE INDEX codegraph_node_repo IF NOT EXISTS FOR (n:CodeNode) ON (n.repo)",
  "CREATE INDEX codegraph_node_name IF NOT EXISTS FOR (n:CodeNode) ON (n.name)",
  "CREATE INDEX codegraph_node_qname IF NOT EXISTS FOR (n:CodeNode) ON (n.qname)",
  "CREATE INDEX codegraph_node_file IF NOT EXISTS FOR (n:CodeNode) ON (n.file)",
];

const ENTITY_FIELDS =
  "n.id AS id, n.kind AS kind, n.file AS file, coalesce(n.qname, n.name) AS qname, n.start AS start, n.end AS end, " +
  "n.loc AS loc, n.cc AS cc, n.exported AS exported, n.fanIn AS fanIn, n.fanOut AS fanOut, n.isTest AS isTest, n.module AS module";

const EDGE_PATTERN = CODE_EDGES.join("|");

/** Integer literal for LIMIT: JS numbers travel as floats and LIMIT rejects 25.0. */
const limitOf = (n: number) => Math.max(1, Math.trunc(n));

export class Neo4jStore implements GraphStore {
  readonly dialect = "neo4j" as const;
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  async loadedFrom(repo: string): Promise<string | null> {
    const rows = await this.db.read("MATCH (r:CodeRepo {id: $repo}) RETURN coalesce(r.path, '') AS path", { repo });
    return rows.length > 0 ? (rows[0].path as string) : null;
  }

  async findByName(repo: string, name: string, limit: number): Promise<EntityRow[]> {
    return (await this.db.read(
      `MATCH (n:CodeNode {repo: $repo}) WHERE n.kind <> 'Folder' AND (n.name = $name OR n.qname = $name)
       RETURN ${ENTITY_FIELDS} ORDER BY file, start LIMIT ${limitOf(limit)}`,
      { repo, name },
    )) as EntityRow[];
  }

  async searchByName(repo: string, fragment: string, limit: number): Promise<EntityRow[]> {
    return (await this.db.read(
      `MATCH (n:CodeNode {repo: $repo}) WHERE n.kind <> 'Folder' AND toLower(coalesce(n.qname, n.name)) CONTAINS toLower($name)
       RETURN ${ENTITY_FIELDS} ORDER BY size(coalesce(n.qname, n.name)), file, start LIMIT ${limitOf(limit)}`,
      { repo, name: fragment },
    )) as EntityRow[];
  }

  async entitiesNamed(repo: string, file: string, name: string): Promise<EntityRow[]> {
    return (await this.db.read(
      `MATCH (n:CodeNode {repo: $repo, file: $path}) WHERE n.kind <> 'File' AND (n.name = $name OR n.qname = $name)
       RETURN ${ENTITY_FIELDS} ORDER BY start`,
      { repo, path: file, name },
    )) as EntityRow[];
  }

  async fileNode(repo: string, file: string): Promise<EntityRow[]> {
    return (await this.db.read(`MATCH (n:CodeNode:File {repo: $repo, file: $path}) RETURN ${ENTITY_FIELDS}`, {
      repo,
      path: file,
    })) as EntityRow[];
  }

  async idsInFiles(repo: string, files: string[]): Promise<string[]> {
    const rows = await this.db.read(
      "MATCH (n:CodeNode {repo: $repo}) WHERE n.file IN $files RETURN n.id AS id ORDER BY id",
      { repo, files },
    );
    return rows.map((r) => r.id as string);
  }

  async neighbors(repo: string, ids: string[], direction: Direction, maxRows: number): Promise<Neighbor[]> {
    const [edge, override] =
      direction === "in"
        ? [`(n:CodeNode)-[r:${EDGE_PATTERN}]->(t:CodeNode)`, "(t:CodeNode)-[r:OVERRIDES]->(n:CodeNode)"]
        : [`(t:CodeNode)-[r:${EDGE_PATTERN}]->(n:CodeNode)`, "(n:CodeNode)-[r:OVERRIDES]->(t:CodeNode)"];
    return (await this.db.read(
      `UNWIND $ids AS tid
       CALL (tid) {
         MATCH ${edge} WHERE t.id = tid RETURN n, type(r) AS via
         UNION
         MATCH ${override} WHERE t.id = tid RETURN n, type(r) AS via
       }
       WITH DISTINCT n, via WHERE n.repo = $repo
       RETURN ${ENTITY_FIELDS}, via ORDER BY id, via`,
      { ids, repo },
      { maxRows },
    )) as Neighbor[];
  }

  async importersOf(repo: string, files: string[], maxRows: number): Promise<{ file: string; isTest: boolean }[]> {
    const rows = await this.db.read(
      `MATCH (a:CodeNode:File {repo: $repo})-[:IMPORTS]->(b:CodeNode:File {repo: $repo}) WHERE b.file IN $files
       RETURN DISTINCT a.file AS file, coalesce(a.isTest, false) AS isTest ORDER BY file`,
      { repo, files },
      { maxRows },
    );
    return rows.map((r) => ({ file: r.file as string, isTest: Boolean(r.isTest) }));
  }

  async importsOf(repo: string, files: string[]): Promise<string[]> {
    const rows = await this.db.read(
      `MATCH (a:CodeNode:File {repo: $repo})-[:IMPORTS]->(b:CodeNode:File) WHERE a.file IN $files
       RETURN DISTINCT b.file AS file ORDER BY file`,
      { repo, files },
    );
    return rows.map((r) => r.file as string);
  }

  async externalPackages(repo: string, files: string[]): Promise<string[]> {
    const rows = await this.db.read(
      `MATCH (a:CodeNode:File {repo: $repo}) WHERE a.file IN $files AND a.external IS NOT NULL
       UNWIND a.external AS pkg RETURN DISTINCT pkg ORDER BY pkg`,
      { repo, files },
    );
    return rows.map((r) => r.pkg as string);
  }

  async fileHistory(repo: string, files: string[]): Promise<{ commits: number; churn: number }> {
    const rows = await this.db.read(
      `MATCH (f:CodeNode:File {repo: $repo}) WHERE f.file IN $files
       RETURN sum(coalesce(f.commits, 0)) AS commits, sum(coalesce(f.churn, 0)) AS churn`,
      { repo, files },
    );
    return { commits: Number(rows[0]?.commits ?? 0), churn: Number(rows[0]?.churn ?? 0) };
  }

  async coChanges(repo: string, files: string[], limit: number): Promise<{ file: string; coChanges: number }[]> {
    const rows = await this.db.read(
      `MATCH (a:CodeNode:File {repo: $repo})-[c:CO_CHANGES]-(b:CodeNode:File) WHERE a.file IN $files
       RETURN b.file AS file, max(c.count) AS coChanges ORDER BY coChanges DESC, file LIMIT ${limitOf(limit)}`,
      { repo, files },
    );
    return rows.map((r) => ({ file: r.file as string, coChanges: Number(r.coChanges) }));
  }

  async rawQuery(repo: string, query: string, params: Row, options: ReadOptions): Promise<Row[]> {
    assertSafeReadQuery(query);
    return this.db.read(query, { ...params, repo }, options);
  }

  /** Delete the repo's nodes, then bulk-create nodes by label and relationships by type. */
  async replaceRepo(p: Projection): Promise<void> {
    for (const q of SCHEMA_STATEMENTS) await this.db.write(q);
    await this.db.autoCommit(
      "MATCH (n:CodeNode {repo: $repo}) CALL { WITH n DETACH DELETE n } IN TRANSACTIONS OF 10000 ROWS",
      { repo: p.repo },
    );
    // Labels and relationship types cannot be parameters; both come from whitelists/sanitizers.
    for (const [label, nodes] of groupBy(p.nodes, (n) => n.label)) {
      for (const c of chunks(nodes, BATCH)) {
        await this.db.write(`UNWIND $rows AS r CREATE (n:CodeNode:\`${label}\`) SET n = r`, {
          rows: c.map((n) => n.props),
        });
      }
    }
    for (const [type, rels] of groupBy(p.rels, (r) => r.type)) {
      for (const c of chunks(rels, BATCH)) {
        await this.db.write(
          `UNWIND $rows AS r MATCH (a:CodeNode {id: r.s}) MATCH (b:CodeNode {id: r.t}) CREATE (a)-[e:\`${type}\`]->(b) SET e = r.p`,
          { rows: c.map(({ s, t, p: props }) => ({ s, t, p: props })) },
        );
      }
    }
    await this.db.write(
      "MERGE (r:CodeRepo {id: $repo}) SET r.path = $path, r.head = $head, r.generator = $generator, " +
        "r.loadedAt = datetime(), r.stats = $stats " +
        "WITH r OPTIONAL MATCH (r)-[old:CONTAINS]->() DELETE old " +
        "WITH DISTINCT r UNWIND $roots AS id MATCH (n:CodeNode {id: id}) MERGE (r)-[:CONTAINS]->(n)",
      { repo: p.repo, ...p.meta, roots: p.roots },
    );
  }

  close(): Promise<void> {
    return this.db.close();
  }
}

export function openNeo4jStore(config: Neo4jConfig): GraphStore {
  return new Neo4jStore(openDb(config));
}
