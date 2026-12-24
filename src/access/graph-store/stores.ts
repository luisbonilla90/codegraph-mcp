import type { GraphStore } from "../../contracts/store.ts";
import type { StoreConfig } from "../../utilities/config.ts";
import { type Logger, NOOP_LOGGER, logEvent } from "../../utilities/logger.ts";
import { PROJECTION_VERSION } from "./projection.ts";

// Composition root for graph stores: how a target is identified and how a store is opened. Only
// the LadybugDB backend exists; adding another means a new adapter, a new StoreConfig variant and
// changes to storeKey and open here (both hardcode ladybug today); domain code and the store port
// do not change.

/**
 * Identity of a store target plus the projection schema version: when it changes, the repo must
 * be reloaded (other database, or the stored shape is outdated).
 */
export function storeKey(c: StoreConfig | undefined): string | null {
  if (!c) return null;
  return `ladybug:${c.dir}#p${PROJECTION_VERSION}`;
}

async function open(c: StoreConfig, logger: Logger): Promise<GraphStore> {
  const t0 = Date.now();
  let mod: typeof import("./ladybug.ts");
  try {
    mod = await import("./ladybug.ts");
  } catch (e) {
    const reason = (e as Error).message.split("\n")[0];
    throw new Error(
      `LadybugDB backend unavailable (${reason}). Install dependencies with \`npm ci\` in codegraph-mcp (prebuilt @ladybugdb/core for linux/darwin x64/arm64, win32 x64).`,
    );
  }
  const store = await mod.openLadybugStore(c.dir);
  logEvent(logger, "info", "store.open", { kind: c.kind, ms: Date.now() - t0 });
  return store;
}

const cache = new Map<string, Promise<GraphStore>>();

/** Opens a store (one per target per process; reused across tool calls). Logs store.open on a cache miss. */
export function openStore(c: StoreConfig, logger: Logger = NOOP_LOGGER): Promise<GraphStore> {
  const key = storeKey(c) as string;
  let s = cache.get(key);
  if (!s) {
    s = open(c, logger);
    s.catch(() => cache.delete(key));
    cache.set(key, s);
  }
  return s;
}

/** Stores of worktrees kept open per process, besides the configured root's (which is never leased). */
export const MAX_WORKTREE_STORES = 2;

/** Uses in progress of each leased store, least recently used first. */
const leases = new Map<string, number>();

async function closeIdle(): Promise<void> {
  const idle: Promise<GraphStore>[] = [];
  for (const [key, uses] of leases) {
    if (leases.size <= MAX_WORKTREE_STORES) break;
    if (uses > 0) continue;
    leases.delete(key);
    const store = cache.get(key);
    cache.delete(key);
    if (store) idle.push(store);
  }
  // A store that failed to open or to close has nothing left to release.
  await Promise.allSettled(idle.map(async (s) => (await s).close()));
}

function addUses(key: string, delta: number): void {
  const uses = (leases.get(key) ?? 0) + delta;
  leases.delete(key); // re-inserted last: most recently used
  leases.set(key, uses);
}

/**
 * Runs `fn` while the worktree store `c` is in use. It may open the store through openStore and query it
 * several times; only stores with no use in progress are closed, so more than MAX_WORKTREE_STORES can be open
 * while that many calls run at once.
 */
export async function leaseStore<T>(c: StoreConfig, fn: () => Promise<T>): Promise<T> {
  const key = storeKey(c) as string;
  addUses(key, 1);
  try {
    await closeIdle();
    return await fn();
  } finally {
    addUses(key, -1);
    await closeIdle();
  }
}

/** Closes every store opened through openStore (CLI exit, tests). */
export async function closeStores(): Promise<void> {
  const all = [...cache.values()];
  cache.clear();
  leases.clear();
  for (const s of all) await (await s).close();
}
