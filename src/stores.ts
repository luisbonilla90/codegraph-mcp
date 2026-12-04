import { type LogFields, type LogLevel, type Logger, NOOP_LOGGER } from "./logger.ts";
import { PROJECTION_VERSION } from "./projection.ts";
import type { GraphStore } from "./store.ts";

// Composition root for graph stores: which backends exist, how a target is identified and how a
// store is opened. Adding a backend means a new adapter, a new StoreConfig variant and one case
// here; domain code and the store port do not change.

export type StoreConfig = { kind: "ladybug"; dir: string };

/**
 * Identity of a store target plus the projection schema version: when it changes, the repo must
 * be reloaded (other database, or the stored shape is outdated).
 */
export function storeKey(c: StoreConfig | undefined): string | null {
  if (!c) return null;
  return `ladybug:${c.dir}#p${PROJECTION_VERSION}`;
}

/** Logs one event; a logger that throws must never change what a tool or a sync does. */
export function logEvent(logger: Logger, level: Exclude<LogLevel, "off">, event: string, fields?: LogFields): void {
  try {
    logger.event(level, event, fields);
  } catch {
    // logging is best effort
  }
}

async function open(c: StoreConfig, logger: Logger): Promise<GraphStore> {
  const t0 = Date.now();
  let mod: typeof import("./ladybug.ts");
  try {
    mod = await import("./ladybug.ts");
  } catch (e) {
    const reason = (e as Error).message.split("\n")[0];
    throw new Error(
      `LadybugDB backend unavailable (${reason}). Install dependencies with \`npm ci\` in codegraph-hardened (prebuilt @ladybugdb/core for linux/darwin x64/arm64, win32 x64).`,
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

/** Closes every store opened through openStore (CLI exit, tests). */
export async function closeStores(): Promise<void> {
  const all = [...cache.values()];
  cache.clear();
  for (const s of all) await (await s).close();
}
