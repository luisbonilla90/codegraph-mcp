import type { Graph, GraphNode } from "./contracts/graph.ts";
import { moduleOf } from "./projection.ts";

// Structural diff of two index graphs (base vs head). Pure and deterministic: no I/O, no
// source code, nothing depends on node/link order, ids or timestamps. Entities are matched
// by (file, kind, qname, ordinal among homonyms ordered by start line), never by id.

export type DiffRef = { file: string; kind: string; qname: string; line?: number };
export type EdgeCounts = { added: number; removed: number };
export type EdgeGroup = {
  target: DiffRef;
  added: number;
  removed: number;
  byType: Record<string, EdgeCounts>;
  sources: DiffRef[];
};
export type Capped<T> = { items: T[]; total: number; truncated: boolean };
export type GraphDiff = {
  files: { added: Capped<string>; removed: Capped<string>; modified: Capped<string> };
  entities: {
    added: Capped<DiffRef>;
    removed: Capped<DiffRef>;
    inModifiedFiles: Capped<{ file: string; entities: number }>;
  };
  edges: { sideEffects: Capped<EdgeGroup>; introduced: Capped<EdgeGroup> };
  brokenDependents: Capped<{ removed: DiffRef; dependents: DiffRef[] }>;
  totals: { edgesByType: Record<string, EdgeCounts>; edgesByModule: Record<string, EdgeCounts> };
  /** Full (uncapped) sorted lists of the added and modified files, for callers that need every path. */
  changedFiles: { added: string[]; modified: string[] };
  truncated: boolean;
};

const DEFAULT_MAX_ITEMS = 50;
const MAX_SOURCES = 5;

type Ent = { key: string; ref: DiffRef; isFile: boolean };
type Edge = { type: string; src: Ent; tgt: Ent };
type Side = {
  all: Map<string, Ent>; // files and entities by match key
  shas: Map<string, string | undefined>; // file path -> content hash
  edges: Map<string, Edge>;
};

// Code-unit order (never localeCompare): identical on every machine and locale. Callers only
// compare distinct strings (map keys, unique paths), so equality never needs a result.
const cmp = (a: string, b: string): number => (a < b ? -1 : 1);
const byKey = (a: { key: string }, b: { key: string }): number => cmp(a.key, b.key);

function refOf(file: string, kind: string, qname: string, start: unknown): DiffRef {
  return typeof start === "number" ? { file, kind, qname, line: start } : { file, kind, qname };
}

function startOf(n: GraphNode): number {
  return typeof n.data?.start === "number" ? n.data.start : Number.POSITIVE_INFINITY;
}

function indexGraph(g: Graph): Side {
  const nodes = [...g.nodes].sort((a, b) => cmp(a.id, b.id));
  const all = new Map<string, Ent>();
  const shas = new Map<string, string | undefined>();
  const byId = new Map<string, Ent>();
  const fileOfId = new Map<string, string>();

  for (const n of nodes) {
    if (n.type !== "File" || typeof n.name !== "string" || shas.has(n.name)) continue;
    shas.set(n.name, typeof n.data?.sha === "string" ? n.data.sha : undefined);
    fileOfId.set(n.id, n.name);
    const ent = { key: `${n.name}\0File\0${n.name}\x000`, ref: refOf(n.name, "File", n.name, undefined), isFile: true };
    all.set(ent.key, ent);
    byId.set(n.id, ent);
  }

  const groups = new Map<string, { node: GraphNode; file: string; kind: string; qname: string }[]>();
  for (const n of nodes) {
    const file = fileOfId.get(n.file_id ?? "");
    if (file === undefined || typeof n.type !== "string" || n.type === "File" || n.type === "Folder") continue;
    const qname = typeof n.data?.qname === "string" ? n.data.qname : (n.name ?? "");
    const groupKey = `${file}\0${n.type}\0${qname}`;
    const members = groups.get(groupKey) ?? [];
    members.push({ node: n, file, kind: n.type, qname });
    groups.set(groupKey, members);
  }
  for (const [groupKey, members] of groups) {
    members.sort((a, b) => startOf(a.node) - startOf(b.node)); // stable: ties keep id order
    members.forEach((m, i) => {
      const ent = { key: `${groupKey}\0${i}`, ref: refOf(m.file, m.kind, m.qname, m.node.data?.start), isFile: false };
      all.set(ent.key, ent);
      byId.set(m.node.id, ent);
    });
  }

  const edges = new Map<string, Edge>();
  for (const l of g.links) {
    const src = byId.get(l.source_id);
    const tgt = byId.get(l.target_id);
    if (!src || !tgt) continue;
    const type = l.type ?? "";
    edges.set(`${type}\0${src.key}\0${tgt.key}`, { type, src, tgt });
  }
  return { all, shas, edges };
}

function capped<T>(items: T[], max: number): Capped<T> {
  return { items: items.slice(0, max), total: items.length, truncated: items.length > max };
}

function bump(map: Map<string, EdgeCounts>, key: string, field: keyof EdgeCounts): void {
  const c = map.get(key) ?? { added: 0, removed: 0 };
  c[field]++;
  map.set(key, c);
}

function sortedRecord(map: Map<string, EdgeCounts>): Record<string, EdgeCounts> {
  const out: Record<string, EdgeCounts> = {};
  for (const k of [...map.keys()].sort(cmp)) out[k] = map.get(k) as EdgeCounts;
  return out;
}

type Group = {
  target: Ent;
  added: number;
  removed: number;
  byType: Map<string, EdgeCounts>;
  sources: Map<string, Ent>;
};

function finishGroups(groups: Map<string, Group>, max: number): Capped<EdgeGroup> {
  const list = [...groups.values()].sort(
    (a, b) => b.added + b.removed - (a.added + a.removed) || byKey(a.target, b.target),
  );
  const items = list.map(
    (g): EdgeGroup => ({
      target: g.target.ref,
      added: g.added,
      removed: g.removed,
      byType: sortedRecord(g.byType),
      sources: [...g.sources.values()]
        .sort(byKey)
        .slice(0, MAX_SOURCES)
        .map((s) => s.ref),
    }),
  );
  return capped(items, max);
}

export function diffGraphs(base: Graph, head: Graph, o: { maxItems?: number } = {}): GraphDiff {
  const max = o.maxItems ?? DEFAULT_MAX_ITEMS;
  const b = indexGraph(base);
  const h = indexGraph(head);

  // Files.
  const status = new Map<string, "added" | "removed" | "modified">();
  for (const [path, sha] of h.shas) {
    if (!b.shas.has(path)) status.set(path, "added");
    else if (b.shas.get(path) !== sha) status.set(path, "modified");
  }
  for (const path of b.shas.keys()) if (!h.shas.has(path)) status.set(path, "removed");
  const listWith = (s: string): string[] =>
    [...status]
      .filter(([, v]) => v === s)
      .map(([p]) => p)
      .sort(cmp);
  const filesWith = (s: string) => capped(listWith(s), max);

  // Entities.
  const added: Ent[] = [];
  const removed: Ent[] = [];
  for (const e of h.all.values()) if (!e.isFile && !b.all.has(e.key)) added.push(e);
  for (const e of b.all.values()) if (!e.isFile && !h.all.has(e.key)) removed.push(e);
  added.sort(byKey);
  removed.sort(byKey);
  const perFile = new Map<string, number>();
  for (const e of [...added, ...removed]) {
    if (status.get(e.ref.file) === "modified") perFile.set(e.ref.file, (perFile.get(e.ref.file) ?? 0) + 1);
  }
  const inModified = [...perFile]
    .map(([file, entities]) => ({ file, entities }))
    .sort((x, y) => y.entities - x.entities || cmp(x.file, y.file));

  // Edges: introduced when the source itself changed, side effect when an untouched source's
  // resolution changed (e.g. a barrel re-export now points elsewhere).
  const introduced = new Map<string, Group>();
  const sideEffects = new Map<string, Group>();
  const byType = new Map<string, EdgeCounts>();
  const byModule = new Map<string, EdgeCounts>();
  const record = (e: Edge, field: keyof EdgeCounts, other: Side) => {
    const changed = status.has(e.src.ref.file) || (!e.src.isFile && !other.all.has(e.src.key));
    const groups = changed ? introduced : sideEffects;
    let g = groups.get(e.tgt.key);
    if (!g) {
      g = { target: e.tgt, added: 0, removed: 0, byType: new Map(), sources: new Map() };
      groups.set(e.tgt.key, g);
    }
    g[field]++;
    bump(g.byType, e.type, field);
    if (!g.sources.has(e.src.key)) g.sources.set(e.src.key, e.src);
    bump(byType, e.type, field);
    bump(byModule, moduleOf(e.src.ref.file), field);
  };
  // Added edges first so refs (line numbers) come from head whenever head knows the entity.
  for (const [k, e] of h.edges) if (!b.edges.has(k)) record(e, "added", b);
  for (const [k, e] of b.edges) if (!h.edges.has(k)) record(e, "removed", h);

  // Dependents of entities that no longer exist, left behind in code nobody touched: the source
  // file has the same sha in base and head (so the source still exists). Sources in added,
  // modified or removed files were edited, deleted or moved with the change and are not reported.
  const broken = new Map<string, { removed: Ent; dependents: Map<string, Ent> }>();
  for (const e of b.edges.values()) {
    if (e.tgt.isFile || h.all.has(e.tgt.key) || status.has(e.src.ref.file)) continue;
    const entry = broken.get(e.tgt.key) ?? { removed: e.tgt, dependents: new Map<string, Ent>() };
    entry.dependents.set(e.src.key, e.src); // unchanged file: same ref in head
    broken.set(e.tgt.key, entry);
  }
  let dependentsTruncated = false;
  const brokenItems = [...broken.values()]
    .map((x) => ({ removed: x.removed, list: [...x.dependents.values()].sort(byKey) }))
    .sort((x, y) => y.list.length - x.list.length || byKey(x.removed, y.removed))
    .map((x) => {
      if (x.list.length > max) dependentsTruncated = true;
      return { removed: x.removed.ref, dependents: x.list.slice(0, max).map((d) => d.ref) };
    });

  const result: GraphDiff = {
    files: { added: filesWith("added"), removed: filesWith("removed"), modified: filesWith("modified") },
    entities: {
      added: capped(
        added.map((e) => e.ref),
        max,
      ),
      removed: capped(
        removed.map((e) => e.ref),
        max,
      ),
      inModifiedFiles: capped(inModified, max),
    },
    edges: { sideEffects: finishGroups(sideEffects, max), introduced: finishGroups(introduced, max) },
    brokenDependents: capped(brokenItems, max),
    totals: { edgesByType: sortedRecord(byType), edgesByModule: sortedRecord(byModule) },
    changedFiles: { added: listWith("added"), modified: listWith("modified") },
    truncated: false,
  };
  const cappedParts: Capped<unknown>[] = [
    ...Object.values(result.files),
    ...Object.values(result.entities),
    ...Object.values(result.edges),
    result.brokenDependents,
  ];
  result.truncated = dependentsTruncated || cappedParts.some((c) => c.truncated);
  return result;
}
