import type { InferenceSkip } from "./graph.ts";

// The graph store port. Domain code (queries.ts, sync.ts) depends only on these interfaces;
// each backend (today ladybug.ts) implements them in its own query dialect. Readers get
// GraphReader, the loader gets GraphWriter, ad-hoc queries go through RawQueryPort (interface
// segregation). Backend selection lives in stores.ts (composition root).

export type Row = Record<string, unknown>;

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

export type EntityRow = {
  id: string;
  kind: string;
  file: string;
  qname: string;
  start?: number;
  end?: number;
  loc?: number;
  cc?: number;
  exported?: boolean;
  fanIn?: number;
  fanOut?: number;
  isTest?: boolean;
  /** Runnable test file (isTest and not a helper/fixture); see isTestEntry. */
  testEntry?: boolean;
  module?: string;
  inference?: InferenceSkip;
};

/** An entity one hop away, with the relationship type that reached it. */
export type Neighbor = EntityRow & { via: string };

/** A MAY_CALL edge: `id` may call `targetId` (inferred by method name). `line` is its first call site. */
export type PossibleCaller = {
  id: string;
  file: string;
  qname: string;
  isTest: boolean;
  line: number;
  targetId: string;
  targetFile: string;
  targetQname: string;
  candidates: number;
};

/** A method left out of the inference by method name; `name` is its qualified name. */
export type ExcludedTarget = { name: string; file: string; reason: InferenceSkip };

export type ReadOptions = { timeoutMs?: number; maxRows?: number };

/** Dependents ("in": who uses t) or dependencies ("out": what t uses). */
export type Direction = "in" | "out";

/** Edges followed by traversals; OVERRIDES is followed in the opposite sense (dispatch). */
export const CODE_EDGES = ["CALLS", "REFERENCES", "EXTENDS", "IMPLEMENTS"] as const;

export interface GraphReader {
  /** Directory the loaded `repo` was indexed from, or null when the repo is not loaded. */
  loadedFrom(repo: string): Promise<string | null>;
  /** Entities (not folders) whose name or qualified name equals `name`; ordered by file, start. */
  findByName(repo: string, name: string, limit: number): Promise<EntityRow[]>;
  /** Entities (not folders) whose qualified name contains `fragment`, case-insensitive; shortest first. */
  searchByName(repo: string, fragment: string, limit: number): Promise<EntityRow[]>;
  /** Entities (not files) in `file` named `name` (name or qualified name); ordered by start. */
  entitiesNamed(repo: string, file: string, name: string): Promise<EntityRow[]>;
  /** The File node for `file` (empty when missing). */
  fileNode(repo: string, file: string): Promise<EntityRow[]>;
  /** Entities (not files or folders) declared in `files`; ordered by file, start, qualified name, id. */
  entitiesIn(repo: string, files: string[]): Promise<EntityRow[]>;
  /** Ids of every node located in `files`. */
  idsInFiles(repo: string, files: string[]): Promise<string[]>;
  /**
   * One traversal hop from `ids`: through CALLS/REFERENCES/EXTENDS/IMPLEMENTS against
   * `direction`, plus OVERRIDES in the opposite sense. Rows sorted by id, then via; at most
   * `maxRows` (callers treat a full page as truncated).
   */
  neighbors(repo: string, ids: string[], direction: Direction, maxRows: number): Promise<Neighbor[]>;
  /** Callers with a MAY_CALL edge into any of `ids`, ordered by file, line, caller, target; at most `maxRows`. */
  possibleCallers(repo: string, ids: string[], maxRows: number): Promise<PossibleCaller[]>;
  /**
   * The methods marked as skipped by the inference among `ids` and the methods of the classes in `ids`,
   * one per (file, name, reason), in no particular order.
   */
  excludedFromInference(repo: string, ids: string[]): Promise<ExcludedTarget[]>;
  /** Files importing any of `files` (one hop), with their test flags. */
  importersOf(
    repo: string,
    files: string[],
    maxRows: number,
  ): Promise<{ file: string; isTest: boolean; testEntry: boolean }[]>;
  /** Files imported by `files`, sorted. */
  importsOf(repo: string, files: string[]): Promise<string[]>;
  /** External packages imported by `files`, sorted. */
  externalPackages(repo: string, files: string[]): Promise<string[]>;
  /** Commits and churn summed over `files` (git history window). */
  fileHistory(repo: string, files: string[]): Promise<{ commits: number; churn: number }>;
  /** Files that co-change with `files`, strongest first (ties by file). */
  coChanges(repo: string, files: string[], limit: number): Promise<{ file: string; coChanges: number }[]>;
}

/** Ad-hoc read-only queries in the backend's own dialect. Implementations must enforce
 * assertSafeReadQuery (query-guard.ts) and a read-only session; `$repo` is bound to `repo`. */
export interface RawQueryPort {
  readonly dialect: "ladybug";
  rawQuery(repo: string, query: string, params: Row, options: ReadOptions): Promise<Row[]>;
}

export interface GraphWriter {
  /** Atomically (from the reader's point of view, as far as the backend allows) replaces a repo. */
  replaceRepo(projection: Projection): Promise<void>;
}

export interface GraphStore extends GraphReader, GraphWriter, RawQueryPort {
  close(): Promise<void>;
}
