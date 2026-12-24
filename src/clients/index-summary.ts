import type { IndexStats } from "../contracts/graph.ts";

export type IndexerResult = { stdout: string; stderr: string };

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
