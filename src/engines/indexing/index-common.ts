import { createHash } from "node:crypto";
import { join, posix } from "node:path";
import type {
  BuiltinGraph,
  EntityKind,
  GraphLink,
  GraphNode,
  IndexStats,
  InferenceSkip,
  LinkKind,
} from "../../contracts/graph.ts";
import type { Skipped } from "../../contracts/repository.ts";
import { byCodeUnit } from "../../utilities/compare.ts";

// Language-agnostic building blocks of the builtin indexers: stable ids, ordinals, test-path rules,
// stats, and the graph assembler (folders, files, entities, de-duplicated links, fan-in/out, final
// sorting). Must not import the TypeScript compiler so another language indexer can reuse it.

const TEST_FILE =
  /(^|\/)(__tests__|__test__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/i;
const TEST_ENTRY_PY = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/i;
const TEST_ENTRY_JS = /(?:(^|\/)__tests__\/)|(?:\.(test|spec)\.[cm]?[jt]sx?$)/i;

export function stableId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24);
}

/** Hashes of an entity's signature and body (16 hex each): never the text itself. */
export type Fingerprint = { sigHash: string; bodyHash?: string };

/** Hashes two token streams; `body` is omitted for entities without one. */
export function fingerprintOf(sig: string[], body: string[] | undefined): Fingerprint {
  const hash = (tokens: string[]) => createHash("sha256").update(tokens.join("\0")).digest("hex").slice(0, 16);
  return body ? { sigHash: hash(sig), bodyHash: hash(body) } : { sigHash: hash(sig) };
}

export function isTestPath(rel: string): boolean {
  return TEST_FILE.test(rel);
}

/**
 * Per-language rule: is `rel` a runnable test file (as opposed to a helper or fixture under test/)?
 * Other languages add their own rule here.
 */
export function isTestEntry(rel: string): boolean {
  if (/\.py$/i.test(rel)) return TEST_ENTRY_PY.test(rel);
  return TEST_ENTRY_JS.test(rel);
}

/** More methods than this share the name: the link would be noise. */
const MAX_CANDIDATES = 8;

/** Repo methods by name, the candidates of calls on untyped receivers; one instance per language. */
export class MayCallCandidates {
  private readonly byName = new Map<string, string[]>();
  private readonly standard: ReadonlySet<string>;
  private readonly reserved: RegExp | undefined;

  /** `standard` and `reserved`: names that never get a link (standard library, names the language reserves). */
  constructor(standard: ReadonlySet<string>, reserved?: RegExp) {
    this.standard = standard;
    this.reserved = reserved;
  }

  add(name: string, id: string): void {
    const ids = this.byName.get(name);
    if (ids) ids.push(id);
    else this.byName.set(name, [id]);
  }

  private skipReason(name: string, candidates: number): InferenceSkip | undefined {
    if (this.standard.has(name) || this.reserved?.test(name)) return "common-name";
    return candidates > MAX_CANDIDATES ? "many-candidates" : undefined;
  }

  /**
   * A MayCall link from `source` to every method called `name`; `line` is the 0-based call site. When the
   * name is not inferred, no link is added and the methods are marked with `data.inference` instead.
   */
  link(builder: GraphBuilder, source: string, name: string, line: number): void {
    const ids = this.byName.get(name);
    if (!ids) return;
    const skip = this.skipReason(name, ids.length);
    for (const id of ids) {
      if (!skip) builder.addLink("MayCall", source, id, { line, candidates: ids.length });
      else {
        const data = builder.nodeById.get(id)?.data;
        if (data) data.inference = skip;
      }
    }
  }
}

export function newStats(skipped: Skipped[]): IndexStats {
  return {
    files: 0,
    entities: 0,
    links: { Call: 0, Reference: 0, Inheritance: 0, Implementation: 0, Override: 0, Import: 0, MayCall: 0 },
    unresolvedCalls: 0,
    externalCalls: 0,
    unresolvedImports: 0,
    syntaxErrors: [],
    skipped,
    ms: 0,
  };
}

/** Per-file counter that disambiguates entities sharing kind and qualified name (order of discovery). */
export class OrdinalCounter {
  private readonly seen = new Map<string, number>();

  next(kind: string, qname: string): number {
    const key = `${kind}\u0000${qname}`;
    const ordinal = this.seen.get(key) ?? 0;
    this.seen.set(key, ordinal + 1);
    return ordinal;
  }
}

export type NewEntity = {
  fileRel: string;
  fileId: string;
  parentId: string;
  kind: EntityKind;
  name: string;
  qname: string;
  ordinal: number;
  /** 0-based first and last line. */
  start: number;
  end: number;
  /** Cyclomatic complexity; omitted for entities without one. */
  cc?: number;
} & Fingerprint;

export type NewFile = { rel: string; sha: string; loc: number; isTest: boolean; testEntry: boolean };

type LinkRecord = GraphLink & { type: string; data: Record<string, unknown> };

const linkKey = (type: string, source: string, target: string) => `${type}\u0000${source}\u0000${target}`;

export class GraphBuilder {
  readonly nodes: GraphNode[] = [];
  readonly nodeById = new Map<string, GraphNode>();
  readonly entityIds = new Set<string>();
  readonly stats: IndexStats;
  private readonly linkMap = new Map<string, LinkRecord>();

  readonly root: string;
  readonly repoId: string;
  private readonly t0: number;

  constructor(root: string, repoId: string, skipped: Skipped[], t0: number = Date.now()) {
    this.root = root;
    this.repoId = repoId;
    this.t0 = t0;
    this.stats = newStats(skipped);
    this.addNode({ id: this.folderId(""), name: "", type: "Folder", path: root, data: { children: [] } });
  }

  private folderId(rel: string): string {
    return stableId(this.repoId, "Folder", rel);
  }

  private addNode(n: GraphNode): GraphNode {
    this.nodes.push(n);
    this.nodeById.set(n.id, n);
    return n;
  }

  private addChild(parentId: string, childId: string): void {
    (this.nodeById.get(parentId)?.data?.children as string[] | undefined)?.push(childId);
  }

  private ensureFolder(rel: string): string {
    const id = this.folderId(rel);
    if (this.nodeById.has(id)) return id;
    const parentRel = posix.dirname(rel) === "." ? "" : posix.dirname(rel);
    const parentId = this.ensureFolder(parentRel);
    this.addNode({
      id,
      name: rel,
      type: "Folder",
      parent_id: parentId,
      path: join(this.root, rel),
      data: { children: [] },
    });
    this.addChild(parentId, id);
    return id;
  }

  /** Adds the File node (and its folders); returns its id. */
  addFile(f: NewFile): string {
    const dir = posix.dirname(f.rel) === "." ? "" : posix.dirname(f.rel);
    const parentId = this.ensureFolder(dir);
    const id = stableId(this.repoId, "File", f.rel);
    this.addNode({
      id,
      name: f.rel,
      type: "File",
      parent_id: parentId,
      path: join(this.root, f.rel),
      data: { children: [], sha: f.sha, loc: f.loc, isTest: f.isTest, testEntry: f.testEntry },
    });
    this.addChild(parentId, id);
    this.stats.files++;
    return id;
  }

  /** Adds an entity node under `parentId`; returns its stable id. */
  addEntity(e: NewEntity): string {
    const id = stableId(this.repoId, e.fileRel, e.kind, e.qname, String(e.ordinal));
    const data: Record<string, unknown> = {
      children: [],
      start: e.start,
      end: e.end,
      qname: e.qname,
      loc: e.end - e.start + 1,
      sigHash: e.sigHash,
    };
    if (e.bodyHash !== undefined) data.bodyHash = e.bodyHash;
    if (e.cc !== undefined) data.cc = e.cc;
    this.addNode({ id, name: e.name, type: e.kind, file_id: e.fileId, parent_id: e.parentId, data });
    this.addChild(e.parentId, id);
    this.entityIds.add(id);
    this.stats.entities++;
    return id;
  }

  /** Marks entity `id` exported when it belongs to file `fileId`. */
  markExported(id: string | undefined, fileId: string): void {
    const n = id ? this.nodeById.get(id) : undefined;
    if (n?.data && n.file_id === fileId) n.data.exported = true;
  }

  /** Lists the external packages a file imports (sorted). */
  setExternal(fileId: string, packages: Set<string>): void {
    const fileNode = this.nodeById.get(fileId);
    if (fileNode?.data && packages.size > 0) fileNode.data.external = [...packages].sort(byCodeUnit);
  }

  /** Adds a link, or bumps `count` of an identical one. Self links are dropped except calls. */
  addLink(type: LinkKind, source: string, target: string, data: Record<string, unknown> = {}): void {
    if (source === target && type !== "Call") return;
    const key = linkKey(type, source, target);
    const existing = this.linkMap.get(key);
    if (existing) {
      existing.data.count = (existing.data.count as number) + 1;
      return;
    }
    this.linkMap.set(key, { source_id: source, target_id: target, type, data: { count: 1, ...data } });
  }

  /** Drops redundant references and inferred calls, sorts links, fills link stats and fan-in/out, and returns the graph. */
  finish(generator: string): BuiltinGraph {
    const { linkMap, stats } = this;
    // References and inferred calls that duplicate a call between the same pair add nothing.
    for (const [key, link] of linkMap) {
      if (
        (link.type === "Reference" || link.type === "MayCall") &&
        linkMap.has(linkKey("Call", link.source_id, link.target_id))
      ) {
        linkMap.delete(key);
      }
    }
    const links = [...linkMap.values()].sort((a, b) => {
      const ka = linkKey(a.type, a.source_id, a.target_id);
      const kb = linkKey(b.type, b.source_id, b.target_id);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    this.applyFan(links);
    stats.ms = Date.now() - this.t0;
    return { path: this.root, repo: this.repoId, generator, nodes: this.nodes, links, stats };
  }

  /** fan-in / fan-out over calls and value/type references (distinct counterparts). */
  private applyFan(links: LinkRecord[]): void {
    const fanIn = new Map<string, Set<string>>();
    const fanOut = new Map<string, Set<string>>();
    for (const l of links) {
      this.stats.links[l.type as LinkKind]++;
      if (l.type !== "Call" && l.type !== "Reference") continue;
      if (!fanIn.has(l.target_id)) fanIn.set(l.target_id, new Set());
      fanIn.get(l.target_id)?.add(l.source_id);
      if (!fanOut.has(l.source_id)) fanOut.set(l.source_id, new Set());
      fanOut.get(l.source_id)?.add(l.target_id);
    }
    for (const id of this.entityIds) {
      const d = this.nodeById.get(id)?.data;
      if (!d) continue;
      d.fanIn = fanIn.get(id)?.size ?? 0;
      d.fanOut = fanOut.get(id)?.size ?? 0;
    }
  }
}
