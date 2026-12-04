import { existsSync, readFileSync } from "node:fs";

// Graph format written by the external `graph` binary (only the fields used here).
export type GraphNode = {
  id: string;
  name?: string;
  type?: string;
  file_id?: string;
  parent_id?: string;
  path?: string;
  data?: { children?: string[]; start?: number; end?: number; [key: string]: unknown };
};
export type GraphLink = { source_id: string; target_id: string; type?: string; data?: unknown };
export type Graph = { nodes: GraphNode[]; links: GraphLink[] };

export type Entity = { name: string; type?: string; start?: number; end?: number };
export type EntityRef = Entity & { file?: string };
export type Relationship = { type?: string; source: EntityRef; target: EntityRef; data?: unknown };

/** A lookup that found nothing; reported to the client as a tool error without the "Error: " prefix. */
export class NotFoundError extends Error {}

export function loadGraph(indexPath: string): Graph {
  if (!existsSync(indexPath)) {
    throw new Error("Index not found. Run the `index` tool first.");
  }
  let graph: unknown;
  try {
    graph = JSON.parse(readFileSync(indexPath, "utf-8"));
  } catch {
    throw new Error("Index file is malformed. Re-run the `index` tool.");
  }
  const g = graph as Partial<Graph> | null;
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.links)) {
    throw new Error("Index file is malformed. Re-run the `index` tool.");
  }
  return g as Graph;
}

// The binary emits nodes, children and links in a different order on every run, so all
// results are sorted. Output for the same repository is therefore byte-for-byte stable.
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = typeof a === "string" ? a : JSON.stringify(a);
  const sb = typeof b === "string" ? b : JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function compareBy<T>(...keys: ((item: T) => unknown)[]): (a: T, b: T) => number {
  return (a, b) => {
    for (const key of keys) {
      const c = compareValues(key(a), key(b));
      if (c !== 0) return c;
    }
    return 0;
  };
}

const entityOrder = compareBy<EntityRef>(
  (e) => e.file,
  (e) => e.start,
  (e) => e.end,
  (e) => e.name,
  (e) => e.type,
);

const relationshipOrder = compareBy<Relationship>(
  (r) => r.type,
  (r) => r.source.file,
  (r) => r.source.start,
  (r) => r.source.end,
  (r) => r.source.name,
  (r) => r.source.type,
  (r) => r.target.file,
  (r) => r.target.start,
  (r) => r.target.end,
  (r) => r.target.name,
  (r) => r.target.type,
  (r) => r.data,
);

function findFile(graph: Graph, path: string): GraphNode {
  const fileNode = graph.nodes.find((n) => n?.type === "File" && n.name === path);
  if (!fileNode) throw new NotFoundError(`File not found: ${path}`);
  return fileNode;
}

function indexById(graph: Graph): Map<string, GraphNode> {
  return new Map(graph.nodes.filter((n) => n).map((n) => [n.id, n]));
}

/** Top-level entities of a file (direct children of the File node), sorted by position. */
export function listFileEntities(graph: Graph, path: string): Entity[] {
  const byId = indexById(graph);
  const fileNode = findFile(graph, path);
  return (fileNode.data?.children ?? [])
    .map((id) => byId.get(id))
    .filter((n): n is GraphNode & { name: string } => Boolean(n?.name))
    .map((n) => ({ name: n.name, type: n.type, start: n.data?.start, end: n.data?.end }))
    .sort(entityOrder);
}

/**
 * Relationships (both directions) of every entity named `name` in file `path`. A file
 * can hold several entities with the same name (e.g. methods `run` in two classes);
 * all of them are included. Links whose endpoints are missing from the graph are dropped.
 */
export function listEntityRelationships(graph: Graph, path: string, name: string): Relationship[] {
  const byId = indexById(graph);
  const fileNode = findFile(graph, path);
  const entityIds = new Set(
    graph.nodes.filter((n) => n && n.name === name && n.file_id === fileNode.id).map((n) => n.id),
  );
  if (entityIds.size === 0) throw new NotFoundError(`Entity not found: ${name} in ${path}`);

  const ref = (n: GraphNode): EntityRef => ({
    name: n.name as string,
    type: n.type,
    start: n.data?.start,
    end: n.data?.end,
    file: n.file_id === undefined ? undefined : byId.get(n.file_id)?.name,
  });

  // Each link is visited once, so a link between two matching entities is reported once.
  const relationships: Relationship[] = [];
  for (const link of graph.links) {
    if (!link || !(entityIds.has(link.source_id) || entityIds.has(link.target_id))) continue;
    const s = byId.get(link.source_id);
    const t = byId.get(link.target_id);
    if (!s || !t) continue;
    relationships.push({ type: link.type, source: ref(s), target: ref(t), data: link.data });
  }
  return relationships.sort(relationshipOrder);
}
