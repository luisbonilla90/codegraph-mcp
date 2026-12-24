import { existsSync, statSync } from "node:fs";
import { ensureIndexDir, indexPathFor, withIndexLock, writeIndex } from "../access/index-access.ts";
import type { BuiltinGraph, IndexStats } from "../contracts/graph.ts";
import { buildIndexAsync } from "../engines/indexing/ts-indexer.ts";
import type { Config } from "../utilities/config.ts";

export type IndexerResult = { stdout: string; stderr: string };

export function assertDirectory(directory: string): void {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`Not a directory: ${directory}`);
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

export function summarize(s: IndexStats): IndexerResult {
  const links = Object.entries(s.links)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  const stdout =
    `files=${s.files} entities=${s.entities} ${links} unresolvedCalls=${s.unresolvedCalls} ` +
    `externalCalls=${s.externalCalls} skipped=${s.skipped.length} ms=${s.ms}`;
  const stderr = s.syntaxErrors.map((e) => `syntax error in ${e.file}: ${e.message}`).join("\n");
  return { stdout, stderr };
}

/** Indexes the repo into `output`; the repo's own index is written under the sync lock. */
export async function runIndexer(config: Config, output = indexPathFor(config)): Promise<IndexerResult> {
  assertDirectory(config.directory);
  ensureIndexDir(config);
  const build = () => indexWorkTree(config, output);
  const graph = output === indexPathFor(config) ? await withIndexLock(config, build) : await build();
  return summarize(graph.stats);
}
