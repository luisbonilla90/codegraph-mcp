import { loadGraph } from "../access/index-access.ts";
import { type Config, indexPathFor } from "../config.ts";
import type { Graph } from "../contracts/graph.ts";
import type { GraphStore } from "../contracts/store.ts";
import { listEntityRelationships, listFileEntities } from "../graph.ts";
import { NOOP_LOGGER } from "../logger.ts";
import { type Target, cypherRead, dependencies, estimateChange, findEntity, impact, testsFor } from "../queries.ts";
import { openStore } from "../stores.ts";
import { type ServerDeps, ensureFresh, syncDeps } from "../sync.ts";

export const defaultServerDeps: ServerDeps = { store: openStore, logger: NOOP_LOGGER };

export const NO_STORE_MESSAGE =
  "Graph store disabled (CODEGRAPH_BACKEND=none): unset it or set CODEGRAPH_BACKEND=ladybug to enable the graph tools.";

export type Manager = ReturnType<typeof createManager>;

/** The query use cases: each brings the graph up to date and then asks an engine. */
export function createManager(config: Config, deps: ServerDeps) {
  /** The JSON index, up to date; works without a graph store. */
  async function freshIndex(): Promise<Graph> {
    await ensureFresh(config, {}, syncDeps(deps));
    return loadGraph(indexPathFor(config));
  }

  /** Brings the graph up to date, then runs `fn` against the configured store (reused across calls). */
  async function withGraph<T>(fn: (g: GraphStore, repo: string) => Promise<T>): Promise<T> {
    if (!config.store) throw new Error(NO_STORE_MESSAGE);
    await ensureFresh(config, {}, syncDeps(deps));
    return fn(await deps.store(config.store), config.repoId);
  }

  return {
    listFileEntities: async (path: string) => listFileEntities(await freshIndex(), path),
    listEntityRelationships: async (path: string, name: string) =>
      listEntityRelationships(await freshIndex(), path, name),
    findEntity: (name: string) => withGraph((g, repo) => findEntity(g, repo, name)),
    impact: (targets: Target[], depth: number) => withGraph((g, repo) => impact(g, repo, targets, depth)),
    dependencies: (targets: Target[], depth: number) => withGraph((g, repo) => dependencies(g, repo, targets, depth)),
    estimateChange: (targets: Target[], depth: number) =>
      withGraph((g, repo) => estimateChange(g, repo, targets, depth)),
    testsFor: (targets: Target[]) => withGraph((g, repo) => testsFor(g, repo, targets)),
    cypherRead: (query: string, params: Record<string, unknown>) =>
      withGraph((g, repo) => cypherRead(g, repo, query, params)),
  };
}
