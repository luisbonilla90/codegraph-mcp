import { existsSync, mkdirSync, statSync } from "node:fs";
import type { Config } from "./config.ts";
import { writeFileAtomic } from "./fsutil.ts";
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
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });
  const graph = await buildIndexAsync(config.directory, config.repoId);
  writeFileAtomic(output, JSON.stringify(graph));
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
