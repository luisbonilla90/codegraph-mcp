import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { withCode } from "../contracts/errors.ts";
import type { BuiltinGraph, Graph } from "../contracts/graph.ts";
import { byCodeUnit } from "../utilities/compare.ts";
import type { Config } from "../utilities/config.ts";
import { withLock, writeFileAtomic } from "../utilities/fsutil.ts";

// The files of the index directory: the JSON index, the sync state, the base-index cache and the
// lock files. Their names, permissions, reads, writes and cleanup live here; when to use them is
// decided by the callers.

export const STATE_VERSION = 3;

export type IndexState = {
  version: number;
  generator: string;
  repoId: string;
  manifest: Record<string, [number, number]>;
  head: string | null;
  store: string | null;
  /**
   * Whether indexable files differed from `head` when this index was built; null outside git. diff_vs_base's
   * `head.dirty` is computed at query time instead.
   */
  dirty: boolean | null;
  /** The index is being rewritten, or was and nothing finished the job: it cannot be trusted as it is. */
  incomplete?: true;
};

type Location = Pick<Config, "directory" | "indexDir" | "lockBase">;

export function ensureIndexDir(config: Location): void {
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });
}

export function repoHash(directory: string): string {
  return createHash("sha256").update(directory).digest("hex").slice(0, 32);
}

/** One index file per repo, named by hash of the absolute path (doesn't leak the path in the filename). */
export function indexPathFor(config: Location): string {
  return join(config.indexDir, `${repoHash(config.directory)}.json`);
}

/** Path of a file of this repo in the index directory: `<repo hash><suffix>`. */
function repoFile(config: Location, suffix: string): string {
  return join(config.indexDir, `${repoHash(config.directory)}${suffix}`);
}

/** Lock file of this repo: in the index directory, except for a worktree (outside the folder cleanup removes). */
function lockFile(config: Location, suffix: string): string {
  return config.lockBase ? `${config.lockBase}${suffix}` : repoFile(config, suffix);
}

/** Creates the directory of the lock files; the index directory itself is created under the lock. */
export function ensureLockDir(config: Location): void {
  mkdirSync(config.lockBase ? dirname(config.lockBase) : config.indexDir, { recursive: true, mode: 0o700 });
}

/** Serializes syncs of one repo across processes. */
export function withIndexLock<T>(config: Location, fn: () => Promise<T>, onWait?: (ms: number) => void): Promise<T> {
  return withLock(lockFile(config, ".lock"), fn, undefined, onWait);
}

/** Serializes base-index builds of one repo; independent of withIndexLock. */
export function withBaseIndexLock<T>(config: Location, fn: () => Promise<T>): Promise<T> {
  return withLock(lockFile(config, ".base.lock"), fn);
}

export function statePathFor(config: Location): string {
  return repoFile(config, ".state.json");
}

/** The state of the last sync; undefined when missing, unreadable or of another version. */
export function readState(config: Location): IndexState | undefined {
  try {
    const s = JSON.parse(readFileSync(statePathFor(config), "utf-8")) as IndexState;
    return s.version === STATE_VERSION ? s : undefined;
  } catch {
    return undefined;
  }
}

export function writeState(config: Location, state: IndexState): void {
  writeFileAtomic(statePathFor(config), JSON.stringify(state));
}

/**
 * To be called, holding the sync lock, before the repo's index is rewritten; only a later writeState clears the
 * mark. What the last complete sync recorded stays readable meanwhile.
 */
export function markStateIncomplete(config: Location): void {
  const state = readState(config);
  if (state) writeState(config, { ...state, incomplete: true });
}

export function removeState(config: Location): void {
  rmSync(statePathFor(config), { force: true });
}

export function indexExists(config: Location): boolean {
  try {
    statSync(indexPathFor(config));
    return true;
  } catch {
    return false;
  }
}

export function loadGraph(indexPath: string): Graph {
  if (!existsSync(indexPath)) {
    throw withCode("index-missing", new Error("Index not found. Run the `index` tool first."));
  }
  let graph: unknown;
  try {
    graph = JSON.parse(readFileSync(indexPath, "utf-8"));
  } catch {
    throw withCode("index-malformed", new Error("Index file is malformed. Re-run the `index` tool."));
  }
  const g = graph as Partial<Graph> | null;
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.links)) {
    throw withCode("index-malformed", new Error("Index file is malformed. Re-run the `index` tool."));
  }
  return g as Graph;
}

/** Atomically writes a graph as JSON (mode 0600); `path` may be outside the index directory. */
export function writeIndex(path: string, graph: BuiltinGraph): void {
  writeFileAtomic(path, JSON.stringify(graph));
}

/** Cache file of the base index of commit `sha` (hex object id). "/" in `generator` becomes "-". */
export function baseIndexPathFor(config: Location, sha: string, generator: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error("base sha must be a full hex commit id");
  return repoFile(config, `.base-${sha}.${generator.replace(/\//g, "-")}.json`);
}

/** The cached base index; undefined unless it is readable and of this generator, repo id and path. */
export function readBaseIndex(config: Config, sha: string, generator: string): BuiltinGraph | undefined {
  try {
    const g = JSON.parse(readFileSync(baseIndexPathFor(config, sha, generator), "utf-8")) as BuiltinGraph;
    const ok =
      g.generator === generator &&
      g.repo === config.repoId &&
      g.path === config.directory &&
      Array.isArray(g.nodes) &&
      Array.isArray(g.links);
    return ok ? g : undefined;
  } catch {
    return undefined;
  }
}

/** Sets the mtime of a cache file, which ranks it for gcBaseIndexes. */
export function touchBaseIndex(path: string, when: Date): void {
  utimesSync(path, when, when);
}

export function writeBaseIndex(config: Location, sha: string, generator: string, graph: BuiltinGraph): void {
  writeIndex(baseIndexPathFor(config, sha, generator), graph);
}

/** Deletes all but the `keep` most recently used base indexes of this repo; returns the removed paths. */
export function gcBaseIndexes(config: Location, keep: number): string[] {
  const prefix = `${repoHash(config.directory)}.base-`;
  let names: string[];
  try {
    names = readdirSync(config.indexDir).filter((n) => n.startsWith(prefix) && n.endsWith(".json"));
  } catch {
    return []; // no index directory yet
  }
  const aged = names.map((n) => ({
    path: join(config.indexDir, n),
    mtime: statSync(join(config.indexDir, n)).mtimeMs,
  }));
  aged.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  const removed = aged.slice(keep).map((a) => a.path);
  for (const p of removed) rmSync(p, { force: true });
  return removed.sort(byCodeUnit);
}

// Indexes of worktrees other than the configured root: $CODEGRAPH_HOME/worktrees/<repo key>/<worktree key>/,
// with the lock files next to the folder.

const WORKTREE_KEY = /^[0-9a-f]{32}$/;

export function worktreeLocation(homeDir: string, commonDir: string, repoId: string, root: string) {
  const repoDir = join(homeDir, "worktrees", repoHash(`${commonDir}\0${repoId}`));
  const key = repoHash(root);
  const indexDir = join(repoDir, key);
  return { repoDir, key, indexDir, lockBase: indexDir, storeDir: join(indexDir, "ladybug") };
}

/** Marks a worktree's index as used now (its mtime ranks it for cleanup); nothing when it does not exist yet. */
export function touchIndexDir(config: Location): void {
  try {
    const now = new Date();
    utimesSync(config.indexDir, now, now);
  } catch {
    // not created yet
  }
}

/** The index folders of `repoDir` (real directories with a hash name), least recently used first. */
export function listWorktreeIndexes(repoDir: string): { key: string; mtimeMs: number }[] {
  let names: string[];
  try {
    names = readdirSync(repoDir).filter((n) => WORKTREE_KEY.test(n));
  } catch {
    return []; // no worktree was indexed yet
  }
  const found: { key: string; mtimeMs: number }[] = [];
  for (const key of names) {
    const st = lstatSync(join(repoDir, key), { throwIfNoEntry: false });
    if (st?.isDirectory()) found.push({ key, mtimeMs: st.mtimeMs });
  }
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs || byCodeUnit(a.key, b.key));
}

/**
 * Removes one worktree index holding both of its locks, if `stillRemovable` then agrees. Never waits: a held
 * lock, like any failure, leaves the folder for a later call. Returns whether it was removed.
 */
export async function removeWorktreeIndex(
  repoDir: string,
  key: string,
  stillRemovable: () => Promise<boolean>,
): Promise<boolean> {
  const dir = join(repoDir, key);
  const remove = async () => {
    if (!(await stillRemovable())) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  };
  const noWait = -1;
  try {
    return await withLock(`${dir}.lock`, () => withLock(`${dir}.base.lock`, remove, noWait), noWait);
  } catch {
    return false;
  }
}
