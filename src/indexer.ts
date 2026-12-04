import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyBinary } from "./binary.ts";
import type { Config } from "./config.ts";
import { buildFilteredView } from "./mirror.ts";
import { sandboxProfile } from "./sandbox.ts";
import { buildIndex } from "./ts-indexer.ts";

export type IndexerResult = { stdout: string; stderr: string };

const STDERR_LIMIT = 4000;
const MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Rewrites absolute paths produced while indexing the mirrored view back to the real
 * repository root. Mutates and returns `graph`. Other values are left untouched.
 */
// biome-ignore lint/suspicious/noExplicitAny: graph format is defined by the external binary
export function relocateIndexPaths(graph: any, viewRoot: string, sourceRoot: string): any {
  const prefix = viewRoot.endsWith("/") ? viewRoot : `${viewRoot}/`;
  const mapPath = (value: string): string => {
    if (value === viewRoot) return sourceRoot;
    if (value.startsWith(prefix)) return `${sourceRoot}/${value.slice(prefix.length)}`;
    return value;
  };
  if (typeof graph.path === "string") graph.path = mapPath(graph.path);
  if (Array.isArray(graph.nodes)) {
    for (const node of graph.nodes) {
      if (node && typeof node.path === "string") node.path = mapPath(node.path);
    }
  }
  return graph;
}

/** Writes `data` to `target` atomically (temp file + rename) with mode 0600. */
export function writeFileAtomic(target: string, data: string): void {
  const tmp = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function execBinary(config: Config, viewRoot: string, binaryOutput: string): Promise<IndexerResult> {
  const file = config.useSandbox ? "/usr/bin/sandbox-exec" : config.binaryPath;
  const argv = config.useSandbox
    ? ["-p", sandboxProfile(config.indexDir), config.binaryPath, viewRoot, binaryOutput]
    : [viewRoot, binaryOutput];
  return new Promise((res, rej) => {
    execFile(
      file,
      argv,
      {
        cwd: config.indexDir,
        env: { PATH: "/usr/bin:/bin", HOME: config.homeDir, LANG: "C" },
        timeout: config.timeoutMs,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const reason =
            error.killed && error.signal ? `timed out after ${config.timeoutMs}ms (${error.signal})` : error.message;
          rej(new Error(`indexer failed: ${reason}\nstderr: ${String(stderr).slice(0, STDERR_LIMIT)}`));
          return;
        }
        res({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/**
 * Indexes the repo with the configured indexer and atomically writes the graph to `output`.
 *
 * Binary indexer: runs the verified binary over a filtered mirror of the repo and atomically writes the
 * relocated graph to `output` (mode 0600). The binary only ever writes inside the index
 * directory (that is all the sandbox allows); the final file is written by this process,
 * so `output` may live anywhere. Temporary views and files are removed on every path.
 */
export async function runIndexer(config: Config, output: string): Promise<IndexerResult> {
  if (!existsSync(config.directory) || !statSync(config.directory).isDirectory()) {
    throw new Error(`Not a directory: ${config.directory}`);
  }
  if (config.indexer === "builtin") return runBuiltinIndexer(config, output);
  return runBinaryIndexer(config, output);
}

/** In-process TypeScript-compiler indexer: no binary, no subprocess, no network. */
async function runBuiltinIndexer(config: Config, output: string): Promise<IndexerResult> {
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });
  const graph = buildIndex(config.directory, config.repoId);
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

async function runBinaryIndexer(config: Config, output: string): Promise<IndexerResult> {
  verifyBinary(config.binaryPath, config.expectedSha256);
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });

  const binaryOutput = join(config.indexDir, `.${randomUUID()}.graph.tmp`);
  const viewRoot = buildFilteredView(config.directory, config.viewsDir);
  try {
    const result = await execBinary(config, viewRoot, binaryOutput);
    if (!existsSync(binaryOutput)) {
      throw new Error("indexer produced no output");
    }
    let graph: unknown;
    try {
      graph = JSON.parse(readFileSync(binaryOutput, "utf-8"));
    } catch {
      throw new Error("indexer produced invalid JSON");
    }
    // biome-ignore lint/suspicious/noExplicitAny: external format
    const g = graph as any;
    if (!g || typeof g !== "object" || !Array.isArray(g.nodes) || !Array.isArray(g.links)) {
      throw new Error("indexer produced a malformed graph (expected nodes[] and links[])");
    }
    relocateIndexPaths(g, viewRoot, config.directory);
    writeFileAtomic(output, JSON.stringify(g));
    // The binary reports the paths it was given; show the real ones instead of internals.
    const relocate = (s: string) => s.split(viewRoot).join(config.directory).split(binaryOutput).join(output);
    return { stdout: relocate(result.stdout), stderr: relocate(result.stderr) };
  } finally {
    rmSync(viewRoot, { recursive: true, force: true });
    rmSync(binaryOutput, { force: true });
  }
}
