import type { Graph, GraphNode } from "./contracts/graph.ts";
import type { GitHistory } from "./contracts/repository.ts";

// Backend-agnostic projection of the JSON index into nodes and relationships. Every graph
// store loads the same Projection, so what a query can see does not depend on the backend. Never carries source code: only scalars and homogeneous lists.

export type Row = Record<string, unknown>;

/** Bump when the projected shape (properties, relationship types, semantics) changes: forces reloads. */
export const PROJECTION_VERSION = 2;

export type ProjectedNode = { label: string; props: Row };
export type ProjectedRel = { type: string; s: string; t: string; p: Row };

export type Projection = {
  repo: string;
  nodes: ProjectedNode[];
  rels: ProjectedRel[];
  /** Nodes without a parent in the index: the repo node CONTAINS them. */
  roots: string[];
  meta: { path: string | null; head: string | null; generator: string; stats: string };
};

export type ProjectionStats = { nodes: number; relationships: Record<string, number> };

export const NODE_LABELS = new Set([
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

/** Index link type → relationship type. Unknown types become UPPER_SNAKE_CASE. */
const REL_TYPES: Record<string, string> = {
  Call: "CALLS",
  Reference: "REFERENCES",
  Inheritance: "EXTENDS",
  Implementation: "IMPLEMENTS",
  Override: "OVERRIDES",
  Import: "IMPORTS",
  ImportSource: "IMPORTS_FROM",
};

/** Relationship types every store must know, even when a repo has none of them. */
export const CORE_REL_TYPES = [
  "CONTAINS",
  "CALLS",
  "REFERENCES",
  "EXTENDS",
  "IMPLEMENTS",
  "OVERRIDES",
  "IMPORTS",
  "CO_CHANGES",
];

/** Always a safe identifier: [A-Z_][A-Z0-9_]*. */
export function relType(type: string | undefined): string {
  if (type && REL_TYPES[type]) return REL_TYPES[type];
  const s = String(type ?? "")
    .replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_")
    .replace(/[^0-9A-Za-z_]/g, "_")
    .replace(/^_+/, "")
    .replace(/(?<!_)_+$/, "")
    .toUpperCase();
  if (!s) return "RELATED_TO";
  return /^\d/.test(s) ? `_${s}` : s;
}

export function nodeLabel(type: string | undefined): string {
  return type && NODE_LABELS.has(type) ? type : "Entity";
}

const MODULE_CONTAINERS = new Set(["src", "lib", "app", "apps", "packages", "libs", "services", "modules"]);

/** How deep a container directory (src/, packages/, …) is looked for, counted from the repo root. */
const MAX_CONTAINER_DEPTH = 2;

/**
 * Coarse module of a repo-relative path: the first segment, extended one directory past the first
 * container (src/, packages/, …) found within the top levels when the file sits below it.
 * `src/api/a.ts` → `src/api`; `queue_manager/src/fetcher/a.js` → `queue_manager/src/fetcher`.
 */
export function moduleOf(rel: string): string {
  const parts = rel.split("/");
  if (parts.length <= 1) return ".";
  const last = Math.min(MAX_CONTAINER_DEPTH, parts.length - 3);
  for (let k = 0; k <= last; k++) {
    if (MODULE_CONTAINERS.has(parts[k])) return parts.slice(0, k + 2).join("/");
  }
  return parts[0];
}

export function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function isScalarList(v: unknown): v is (string | number | boolean)[] {
  return Array.isArray(v) && v.every(isScalar) && new Set(v.map((x) => typeof x)).size <= 1;
}

/** Flat properties for one index node (scalars and homogeneous lists only, never source). */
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

/** Builds the projection of one repo's index (plus optional git history). Deterministic. */
export function buildProjection(
  graph: Graph & { path?: string; generator: string; stats?: unknown },
  repo: string,
  history?: GitHistory,
): Projection {
  const nodes = graph.nodes.filter((n) => n?.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const fileIdByName = new Map<string, string>();
  for (const n of nodes) if (n.type === "File" && n.name) fileIdByName.set(n.name, n.id);

  const projected: ProjectedNode[] = nodes.map((n) => {
    const fileNode = n.file_id ? byId.get(n.file_id) : undefined;
    const props = nodeProperties(n, repo, fileNode?.name);
    // Entities inherit the test flag of their file, so queries can tell test code apart.
    if (fileNode?.data?.isTest !== undefined && props.isTest === undefined) props.isTest = fileNode.data.isTest;
    if (fileNode?.data?.testEntry !== undefined && props.testEntry === undefined) {
      props.testEntry = fileNode.data.testEntry;
    }
    if (n.type === "File" && history && n.name) {
      const h = history.files.get(n.name);
      props.commits = h?.commits ?? 0;
      props.churn = h?.churn ?? 0;
      props.authors = h?.authors ?? 0;
      if (h?.lastChange) props.lastChange = h.lastChange;
    }
    return { label: nodeLabel(n.type), props };
  });

  const rels: ProjectedRel[] = [];
  const addRel = (type: string, s: string, t: string, p: Row = {}) => {
    if (byId.has(s) && byId.has(t)) rels.push({ type, s, t, p });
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

  return {
    repo,
    nodes: projected,
    rels,
    roots: nodes.filter((n) => !n.parent_id || !byId.has(n.parent_id)).map((n) => n.id),
    meta: {
      path: graph.path ?? null,
      head: history?.head ?? null,
      generator: graph.generator,
      stats: JSON.stringify(graph.stats ?? {}),
    },
  };
}

/** Node count and relationship counts by type (sorted), as reported after a load. */
export function projectionStats(p: Projection): ProjectionStats {
  const relationships: Record<string, number> = {};
  for (const r of [...p.rels].sort((a, b) => a.type.localeCompare(b.type))) {
    relationships[r.type] = (relationships[r.type] ?? 0) + 1;
  }
  return { nodes: p.nodes.length, relationships };
}

/** Groups items by key, keys sorted, preserving item order within a group. */
export function groupBy<T>(items: T[], key: (t: T) => string): [string, T[]][] {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const g = m.get(k);
    if (g) g.push(it);
    else m.set(k, [it]);
  }
  return [...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export function* chunks<T>(xs: T[], n: number): Generator<T[]> {
  for (let i = 0; i < xs.length; i += n) yield xs.slice(i, i + n);
}
