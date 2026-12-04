import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { type Config, indexPathFor, repoHash } from "./config.ts";
import { readHistory } from "./git.ts";
import type { Graph } from "./graph.ts";
import { runIndexer, writeFileAtomic } from "./indexer.ts";
import { type ProjectionStats, buildProjection, projectionStats } from "./projection.ts";
import type { GraphStore } from "./store.ts";
import { type StoreConfig, openStore, storeKey } from "./stores.ts";
import { GENERATOR, buildIndex } from "./ts-indexer.ts";
import { walkSources } from "./walk.ts";

// Keeps the JSON index and its graph-store projection in step with the working tree. Before a
// graph query the tree is stat-ed (cheap); only when a file was added, removed or changed
// (size/mtime), or HEAD moved, is the repo re-indexed and the store reloaded. A lock file
// serializes work across processes (several MCP servers on one repo); within a process,
// concurrent callers share the same in-flight sync.

export const STATE_VERSION = 2;
export const LOCK_STALE_MS = 15 * 60 * 1000;
export const LOCK_WAIT_MS = 20 * 60 * 1000;
/** A freshness check this recent is trusted without re-walking the tree. */
export const CHECK_INTERVAL_MS = 2000;

type State = {
  version: number;
  generator: string;
  repoId: string;
  manifest: Record<string, [number, number]>;
  head: string | null;
  store: string | null;
};

export type SyncResult = {
  status: "fresh" | "reindexed";
  reason?: string;
  ms: number;
  files?: number;
  entities?: number;
  projection?: ProjectionStats;
};

export type SyncDeps = { store: (c: StoreConfig) => Promise<GraphStore>; now: () => number };
const defaultDeps: SyncDeps = { store: openStore, now: () => Date.now() };

export function statePathFor(config: Config): string {
  return join(config.indexDir, `${repoHash(config.directory)}.state.json`);
}

function lockPathFor(config: Config): string {
  return join(config.indexDir, `${repoHash(config.directory)}.lock`);
}

function readState(path: string): State | undefined {
  try {
    const s = JSON.parse(readFileSync(path, "utf-8")) as State;
    return s.version === STATE_VERSION ? s : undefined;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `fn` holding an exclusive lock file. Stale locks (dead pid or too old) are broken. */
export async function withLock<T>(lockPath: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let stale = false;
      try {
        const pid = Number(readFileSync(lockPath, "utf-8"));
        const age = Date.now() - statSync(lockPath).mtimeMs;
        stale = age > LOCK_STALE_MS || (pid > 0 && pid !== process.pid && !pidAlive(pid));
      } catch {
        continue; // lock vanished between open and read: retry
      }
      if (stale) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for index lock ${lockPath}`);
      await sleep(150);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function manifestOf(directory: string): Record<string, [number, number]> {
  const m: Record<string, [number, number]> = {};
  for (const f of walkSources(directory).files) m[f.rel] = [f.size, Math.trunc(f.mtimeMs)];
  return m;
}

function sameManifest(a: Record<string, [number, number]>, b: Record<string, [number, number]>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => b[k] !== undefined && b[k][0] === a[k][0] && b[k][1] === a[k][1]);
}

const inFlight = new Map<string, Promise<SyncResult>>();
const lastCheck = new Map<string, number>();

/**
 * Makes sure the index (and the graph-store projection, when configured) reflects the working tree.
 * `force` re-indexes unconditionally.
 */
export function ensureFresh(
  config: Config,
  options: { force?: boolean } = {},
  deps: SyncDeps = defaultDeps,
): Promise<SyncResult> {
  const key = config.directory;
  const running = inFlight.get(key);
  if (running && !options.force) return running;
  if (!options.force && deps.now() - (lastCheck.get(key) ?? 0) < CHECK_INTERVAL_MS) {
    return Promise.resolve({ status: "fresh", ms: 0, reason: "checked recently" });
  }
  const p = doSync(config, Boolean(options.force), deps).finally(() => {
    inFlight.delete(key);
    lastCheck.set(key, deps.now());
  });
  inFlight.set(key, p);
  return p;
}

/** Forgets in-process freshness memory (tests, or after external changes to the index dir). */
export function resetFreshness(): void {
  lastCheck.clear();
}

async function doSync(config: Config, force: boolean, deps: SyncDeps): Promise<SyncResult> {
  const t0 = deps.now();
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });
  return withLock(lockPathFor(config), async () => {
    const statePath = statePathFor(config);
    const indexPath = indexPathFor(config);
    const manifest = manifestOf(config.directory);
    const history = await readHistory(config.directory, (p) => p in manifest);
    const head = history?.head ?? null;
    const target = storeKey(config.store);
    const prev = readState(statePath);
    let indexExists = true;
    try {
      statSync(indexPath);
    } catch {
      indexExists = false;
    }

    const generator = config.indexer === "builtin" ? GENERATOR : "external-binary";
    let reason: string | undefined;
    if (force) reason = "forced";
    else if (!prev || !indexExists) reason = "no previous index";
    else if (prev.generator !== generator || prev.repoId !== config.repoId) reason = "indexer changed";
    else if (!sameManifest(prev.manifest, manifest)) reason = "files changed";
    else if (prev.head !== head) reason = "HEAD moved";
    else if (prev.store !== target) reason = "graph store changed";
    else if (config.store) {
      const from = await (await deps.store(config.store)).loadedFrom(config.repoId);
      if (from === null) reason = "repo missing in graph store";
      else if (from !== config.directory) reason = "repo id loaded from another directory";
    }
    if (!reason) return { status: "fresh", ms: deps.now() - t0 };

    let graph: Graph & { stats?: { entities?: number; files?: number } };
    if (config.indexer === "builtin") {
      graph = buildIndex(config.directory, config.repoId);
      writeFileAtomic(indexPath, JSON.stringify(graph));
    } else {
      await runIndexer(config, indexPath);
      graph = JSON.parse(readFileSync(indexPath, "utf-8"));
    }

    let projection: ProjectionStats | undefined;
    if (config.store) {
      const p = buildProjection(graph, config.repoId, history);
      p.meta.path = config.directory; // identifies the checkout (two clones may share a repo id)
      await (await deps.store(config.store)).replaceRepo(p);
      projection = projectionStats(p);
    }
    const state: State = {
      version: STATE_VERSION,
      generator,
      repoId: config.repoId,
      manifest,
      head,
      store: target,
    };
    writeFileAtomic(statePath, JSON.stringify(state));
    return {
      status: "reindexed",
      reason,
      ms: deps.now() - t0,
      files: graph.stats?.files,
      entities: graph.stats?.entities,
      projection,
    };
  });
}
