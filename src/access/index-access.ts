import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { BuiltinGraph, Graph } from "../contracts/graph.ts";
import { byCodeUnit } from "../utilities/compare.ts";
import type { Config } from "../utilities/config.ts";
import { withLock, writeFileAtomic } from "../utilities/fsutil.ts";

// The files of the index directory: the JSON index, the sync state, the base-index cache and the
// lock files. Their names, permissions, reads, writes and cleanup live here; when to use them is
// decided by the callers.

export const STATE_VERSION = 2;

export type IndexState = {
  version: number;
  generator: string;
  repoId: string;
  manifest: Record<string, [number, number]>;
  head: string | null;
  store: string | null;
};

type Location = Pick<Config, "directory" | "indexDir">;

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

/** Serializes syncs of one repo across processes. */
export function withIndexLock<T>(config: Location, fn: () => Promise<T>, onWait?: (ms: number) => void): Promise<T> {
  return withLock(repoFile(config, ".lock"), fn, undefined, onWait);
}

/** Serializes base-index builds of one repo; independent of withIndexLock. */
export function withBaseIndexLock<T>(config: Location, fn: () => Promise<T>): Promise<T> {
  return withLock(repoFile(config, ".base.lock"), fn);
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
