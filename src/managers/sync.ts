import { type ProjectionStats, buildProjection, projectionStats } from "../access/graph-store/projection.ts";
import { openStore, storeKey } from "../access/graph-store/stores.ts";
import {
  type IndexState,
  STATE_VERSION,
  ensureIndexDir,
  ensureLockDir,
  indexExists,
  indexPathFor,
  markStateIncomplete,
  readState,
  removeState,
  withIndexLock,
  writeState,
} from "../access/index-access.ts";
import { gitHead, readHistory } from "../access/repository/git.ts";
import { workTreeDirty } from "../access/repository/repository-access.ts";
import { walkSources } from "../access/repository/walk.ts";
import type { BuiltinGraph, IndexStats } from "../contracts/graph.ts";
import type { GraphStore } from "../contracts/store.ts";
import { GENERATOR } from "../engines/indexing/ts-indexer.ts";
import type { Config, StoreConfig } from "../utilities/config.ts";
import { type Logger, NOOP_LOGGER, logEvent } from "../utilities/logger.ts";
import { assertDirectory, indexWorkTree } from "./indexer.ts";

// Keeps the JSON index and its graph-store projection in step with the working tree. Before a
// graph query the tree is stat-ed (cheap); only when a file was added, removed or changed
// (size/mtime), or HEAD moved, is the repo re-indexed and the store reloaded. A lock file
// serializes work across processes (several MCP servers on one repo); within a process,
// concurrent callers share the same in-flight sync.

/**
 * A freshness check this recent is trusted without re-walking the tree; it only groups calls made together.
 * Counted from the moment the files were read, and only for a sync that succeeded.
 */
export const CHECK_INTERVAL_MS = 250;

export type SyncResult = {
  status: "fresh" | "reindexed";
  reason?: string;
  ms: number;
  files?: number;
  entities?: number;
  stats?: IndexStats;
  projection?: ProjectionStats;
};

export type SyncDeps = { store: (c: StoreConfig) => Promise<GraphStore>; now: () => number; logger: Logger };
export const defaultSyncDeps: SyncDeps = { store: openStore, now: () => Date.now(), logger: NOOP_LOGGER };
const defaultDeps = defaultSyncDeps;

export type ServerDeps = { store: (c: StoreConfig) => Promise<GraphStore>; sync?: SyncDeps; logger: Logger };

/** Sync dependencies for a tool call: explicit ones, or the defaults sharing the server's store and logger. */
export const syncDeps = (deps: ServerDeps): SyncDeps =>
  deps.sync ?? { ...defaultSyncDeps, store: deps.store, logger: deps.logger };

const relCount = (p: ProjectionStats): number => Object.values(p.relationships).reduce((a, b) => a + b, 0);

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

/** A sync in progress; `readAt` is set once it has started reading the files. */
type Run = { promise: Promise<SyncResult>; readAt?: number };

const inFlight = new Map<string, Run>();
const lastCheck = new Map<string, number>();

/**
 * Makes sure the index (and the graph-store projection, when configured) reflects the working tree.
 * `force` re-indexes unconditionally; `recheck` skips the recent-check shortcut but still re-indexes only
 * when something changed. A caller shares a sync in progress only while what that sync read is still recent
 * enough for it; otherwise its own sync runs after that one.
 */
export function ensureFresh(
  config: Config,
  options: { force?: boolean; recheck?: boolean } = {},
  deps: SyncDeps = defaultDeps,
): Promise<SyncResult> {
  const key = `${config.indexDir}\0${config.directory}`;
  const recent = (t: number): boolean => !options.recheck && deps.now() - t < CHECK_INTERVAL_MS;
  const running = inFlight.get(key);
  if (running && !options.force && (running.readAt === undefined || recent(running.readAt))) return running.promise;
  // A worktree's index may have been removed by another process's cleanup since the last check.
  const removed = config.lockBase !== undefined && !indexExists(config);
  if (!running && !removed && !options.force && recent(lastCheck.get(key) ?? 0)) {
    return Promise.resolve({ status: "fresh", ms: 0, reason: "checked recently" });
  }
  const run = {} as Run;
  const sync = () =>
    doSync(config, Boolean(options.force), deps, () => {
      run.readAt = deps.now();
    });
  // A forced sync starts at once (the lock serializes it); one that is only too late to share the running sync
  // is queued here, so that a long re-index cannot make it time out on the lock.
  const started = running && !options.force ? running.promise.then(sync, sync) : sync();
  run.promise = started
    .then(
      (result) => {
        // Never moved back: a sync that ends late may have read before the one already recorded.
        lastCheck.set(key, Math.max(lastCheck.get(key) ?? 0, run.readAt as number));
        return result;
      },
      (error) => {
        lastCheck.delete(key); // the next call must look again, whatever an earlier sync found
        throw error;
      },
    )
    .finally(() => {
      if (inFlight.get(key) === run) inFlight.delete(key);
    });
  inFlight.set(key, run);
  return run.promise;
}

/** Forgets in-process freshness memory (tests, or after external changes to the index dir). */
export function resetFreshness(): void {
  lastCheck.clear();
}

type Rebuilt = { graph: BuiltinGraph; projection?: ProjectionStats };

/** Writes the repo's index and, with a store configured, reloads it. */
async function rebuild(config: Config, deps: SyncDeps, manifest: Record<string, [number, number]>): Promise<Rebuilt> {
  const { logger } = deps;
  const tBuild = deps.now();
  const graph = await indexWorkTree(config, indexPathFor(config));
  const { files, entities } = graph.stats;
  logEvent(logger, "info", "index.build", {
    files,
    entities,
    ms: deps.now() - tBuild,
    rssMB: Math.round(process.memoryUsage().rss / 1048576),
  });

  let projection: ProjectionStats | undefined;
  if (config.store) {
    const history = await readHistory(config.directory, (p) => p in manifest);
    const p = buildProjection(graph, config.repoId, history);
    p.meta.path = config.directory; // identifies the checkout (two clones may share a repo id)
    const tLoad = deps.now();
    await (await deps.store(config.store)).replaceRepo(p);
    projection = projectionStats(p);
    logEvent(logger, "info", "store.reload", {
      ms: deps.now() - tLoad,
      nodes: projection.nodes,
      rels: relCount(projection),
    });
  }
  return { graph, projection };
}

/** `onRead` is called with the lock held, right before the files are read. */
async function doSync(config: Config, force: boolean, deps: SyncDeps, onRead: () => void): Promise<SyncResult> {
  const t0 = deps.now();
  assertDirectory(config.directory);
  ensureLockDir(config);
  const { logger } = deps;
  return withIndexLock(
    config,
    async () => {
      ensureIndexDir(config);
      onRead();
      const manifest = manifestOf(config.directory);
      const head = (await gitHead(config.directory)) ?? null;
      const target = storeKey(config.store);
      const prev = readState(config);
      const hasIndex = indexExists(config);

      let reason: string | undefined;
      if (force) reason = "forced";
      else if (!prev || prev.incomplete || !hasIndex) reason = "no previous index";
      else if (prev.generator !== GENERATOR || prev.repoId !== config.repoId) reason = "indexer changed";
      else if (!sameManifest(prev.manifest, manifest)) reason = "files changed";
      else if (prev.head !== head) reason = "HEAD moved";
      else if (prev.store !== target) reason = "graph store changed";
      else if (config.store) {
        const from = await (await deps.store(config.store)).loadedFrom(config.repoId);
        if (from === null) reason = "repo missing in graph store";
        else if (from !== config.directory) reason = "repo id loaded from another directory";
      }
      if (!reason) {
        const ms = deps.now() - t0;
        logEvent(logger, "debug", "sync", { status: "fresh", ms });
        return { status: "fresh", ms };
      }

      // From here the files on disk can disagree with the state until it is written again, also if the process dies.
      markStateIncomplete(config);
      let built: Rebuilt;
      try {
        built = await rebuild(config, deps, manifest);
      } catch (error) {
        removeState(config); // failed, not in progress: there is nothing left to describe
        throw error;
      }
      const { graph, projection } = built;
      const { files, entities } = graph.stats;
      const state: IndexState = {
        version: STATE_VERSION,
        generator: GENERATOR,
        repoId: config.repoId,
        manifest,
        head,
        store: target,
        dirty: head === null ? null : workTreeDirty(config, head),
      };
      writeState(config, state);
      const ms = deps.now() - t0;
      logEvent(logger, "info", "sync", {
        status: "reindexed",
        reason,
        ms,
        ...(projection ? { nodes: projection.nodes, rels: relCount(projection) } : {}),
      });
      return { status: "reindexed", reason, ms, files, entities, stats: graph.stats, projection };
    },
    (ms) => logEvent(logger, "info", "lock.wait", { ms }),
  );
}
