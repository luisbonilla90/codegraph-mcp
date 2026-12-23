import { existsSync, statSync } from "node:fs";
import { ensureIndexDir, writeIndex } from "./access/index-access.ts";
import type { Config } from "./config.ts";
import { buildIndexAsync } from "./ts-indexer.ts";

export type IndexerResult = { stdout: string; stderr: string };

/**
 * Indexes the repo in-process and atomically writes the graph to `output` (mode 0600).
 * No subprocess of its own, no network, no execution of repo code.
 */
export async function runIndexer(config: Config, output: string): Promise<IndexerResult> {
  if (!existsSync(config.directory) || !statSync(config.directory).isDirectory()) {
    throw new Error(`Not a directory: ${config.directory}`);
  }
  ensureIndexDir(config);
  const graph = await buildIndexAsync(config.directory, config.repoId);
  writeIndex(output, graph);
  const s = graph.stats;
  const links = Object.entries(s.links)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  const stdout =
    `files=${s.files} entities=${s.entities} ${links} unresolvedCalls=${s.unresolvedCalls} ` +
    `externalCalls=${s.externalCalls} skipped=${s.skipped.length} ms=${s.ms}`;
  const stderr = s.syntaxErrors.map((e) => `syntax error in ${e.file}: ${e.message}`).join("\n");
  return { stdout, stderr };
}
