import { closeStores, openStore } from "../access/graph-store/stores.ts";
import { indexPathFor, loadGraph } from "../access/index-access.ts";
import type { Graph } from "../contracts/graph.ts";
import type { GraphStore } from "../contracts/store.ts";
import { listEntityRelationships, listFileEntities } from "../engines/analysis/graph.ts";
import {
  type Target,
  cypherRead,
  dependencies,
  estimateChange,
  findEntity,
  impact,
  testsFor,
} from "../engines/analysis/queries.ts";
import type { Config } from "../utilities/config.ts";
import { type Logger, NOOP_LOGGER } from "../utilities/logger.ts";
import { diffVsBase } from "./diff-tool.ts";
import { assertDirectory, runIndexer } from "./indexer.ts";
import { type ServerDeps, ensureFresh, syncDeps } from "./sync.ts";

/** Server dependencies whose stores log through `logger`. */
export function serverDeps(logger: Logger): ServerDeps {
  return { store: (c) => openStore(c, logger), logger };
}

export const defaultServerDeps: ServerDeps = serverDeps(NOOP_LOGGER);

export const NO_STORE_MESSAGE =
  "Graph store disabled (CODEGRAPH_BACKEND=none): unset it or set CODEGRAPH_BACKEND=ladybug to enable the graph tools.";

export type Manager = ReturnType<typeof createManager>;

/**
 * The use cases: startup check, indexing, shutdown, the queries (bring the graph up to date, then ask an engine)
 * and the diff against the base branch.
 */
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
    checkDirectory: () => assertDirectory(config.directory),
    /** Re-indexes (and reloads the store) even when nothing changed. */
    index: () => ensureFresh(config, { force: true }, syncDeps(deps)),
    /** Writes only the JSON index, to `output` or to the repo's own index. */
    indexTo: (output?: string) => runIndexer(config, output),
    close: () => closeStores(),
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
    diffVsBase: (args: { base?: string; maxItems?: number }) => diffVsBase(config, args, deps),
  };
}
