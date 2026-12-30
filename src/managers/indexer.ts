import { existsSync, statSync } from "node:fs";
import {
  ensureIndexDir,
  indexPathFor,
  markStateIncomplete,
  withIndexLock,
  writeIndex,
} from "../access/index-access.ts";
import { withCode } from "../contracts/errors.ts";
import type { BuiltinGraph, IndexStats } from "../contracts/graph.ts";
import { buildIndexAsync } from "../engines/indexing/ts-indexer.ts";
import type { Config } from "../utilities/config.ts";

export function assertDirectory(directory: string): void {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw withCode("not-a-directory", new Error(`Not a directory: ${directory}`));
  }
}

/**
 * Builds the index of the work tree and atomically writes it to `path` (mode 0600).
 * No subprocess of its own, no network, no execution of repo code.
 */
export async function indexWorkTree(config: Config, path: string): Promise<BuiltinGraph> {
  const graph = await buildIndexAsync(config.directory, config.repoId);
  writeIndex(path, graph);
  return graph;
}

/**
 * Indexes the repo into `output`; the repo's own index is written under the sync lock. It is not loaded into the
 * store and its state is not recorded, so the next freshness check re-indexes.
 */
export async function runIndexer(config: Config, output = indexPathFor(config)): Promise<IndexStats> {
  assertDirectory(config.directory);
  ensureIndexDir(config);
  const build = () => indexWorkTree(config, output);
  const own = () => {
    markStateIncomplete(config);
    return build();
  };
  const graph = output === indexPathFor(config) ? await withIndexLock(config, own) : await build();
  return graph.stats;
}
