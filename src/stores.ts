import type { Neo4jConfig } from "./config.ts";
import { PROJECTION_VERSION } from "./projection.ts";
import type { GraphStore } from "./store.ts";

// Composition root for graph stores: which backends exist, how a target is identified and how a
// store is opened. Adding a backend means a new adapter plus one case here; domain code and the
// store port do not change.

export type StoreConfig = { kind: "neo4j"; neo4j: Neo4jConfig } | { kind: "ladybug"; dir: string };

/**
 * Identity of a store target plus the projection schema version: when it changes, the repo must
 * be reloaded (other database, or the stored shape is outdated).
 */
export function storeKey(c: StoreConfig | undefined): string | null {
  if (!c) return null;
  const target = c.kind === "neo4j" ? `${c.neo4j.uri}/${c.neo4j.database}` : `ladybug:${c.dir}`;
  return `${target}#p${PROJECTION_VERSION}`;
}

async function open(c: StoreConfig): Promise<GraphStore> {
  if (c.kind === "neo4j") return (await import("./neo4j.ts")).openNeo4jStore(c.neo4j);
  let mod: typeof import("./ladybug.ts");
  try {
    mod = await import("./ladybug.ts");
  } catch (e) {
    const reason = (e as Error).message.split("\n")[0];
    throw new Error(
      `LadybugDB backend unavailable (${reason}). Install dependencies with \`npm ci\` in codegraph-hardened (prebuilt @ladybugdb/core for linux/darwin x64/arm64, win32 x64).`,
    );
  }
  return mod.openLadybugStore(c.dir);
}

const cache = new Map<string, Promise<GraphStore>>();

/** Opens a store (one per target per process; reused across tool calls). */
export function openStore(c: StoreConfig): Promise<GraphStore> {
  const key = storeKey(c) as string;
  let s = cache.get(key);
  if (!s) {
    s = open(c);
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
