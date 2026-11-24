import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, normalize, resolve } from "node:path";

// SHA-256 of https://github.com/CartographAI/graph/releases/download/v0.1.0/graph
// (Mach-O arm64), verified 2026-11-17. Override only if you build/verify your own binary.
export const PINNED_BINARY_SHA256 = "bb6048a639c39a8f83cf8be5b5744289229843e7d39b7bffa04f4501ab9f1c8d";

export const DEFAULT_INDEX_TIMEOUT_MS = 10 * 60 * 1000;

export const USAGE = [
  "Usage: mcp-server-codegraph <directory>",
  "       mcp-server-codegraph --index-only <directory> [<output.json>]",
].join("\n");

export class UsageError extends Error {}

export type Config = {
  /** Absolute, normalized path of the repository to index. */
  directory: string;
  /** CODEGRAPH_HOME: holds bin/, indexes/ and views/. */
  homeDir: string;
  binaryPath: string;
  expectedSha256: string;
  indexDir: string;
  viewsDir: string;
  useSandbox: boolean;
  timeoutMs: number;
};

export type Cli = { mode: "server"; config: Config } | { mode: "index-only"; config: Config; output: string };

export function expandHome(filepath: string, homedir: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return join(homedir, filepath.slice(1));
  }
  return filepath;
}

function absolute(filepath: string, homedir: string): string {
  return normalize(resolve(expandHome(filepath, homedir)));
}

/**
 * Canonical repo path: symlinks resolved, so the same repository always maps to the
 * same index whether it is reached via a symlink, a relative path or /var vs /private/var.
 * Falls back to the plain absolute path when it does not exist (reported later).
 */
function canonical(filepath: string): string {
  try {
    return realpathSync(filepath);
  } catch {
    return filepath;
  }
}

export function resolveConfig(
  directoryArg: string,
  env: Record<string, string | undefined>,
  platform: string,
  homedir: string,
): Config {
  const homeDir = absolute(env.CODEGRAPH_HOME ?? "~/.codegraph", homedir);
  const timeoutRaw = env.CODEGRAPH_INDEX_TIMEOUT_MS;
  let timeoutMs = DEFAULT_INDEX_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    if (!/^[1-9]\d*$/.test(timeoutRaw)) {
      throw new UsageError(`CODEGRAPH_INDEX_TIMEOUT_MS must be a positive integer, got "${timeoutRaw}"`);
    }
    timeoutMs = Number(timeoutRaw);
  }
  return {
    directory: canonical(absolute(directoryArg, homedir)),
    homeDir,
    binaryPath: absolute(env.CODEGRAPH_BINARY ?? join(homeDir, "bin", "graph"), homedir),
    expectedSha256: (env.CODEGRAPH_BINARY_SHA256 ?? PINNED_BINARY_SHA256).toLowerCase(),
    indexDir: join(homeDir, "indexes"),
    viewsDir: join(homeDir, "views"),
    useSandbox: platform === "darwin" && env.CODEGRAPH_SANDBOX !== "0",
    timeoutMs,
  };
}

export function parseCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  platform: string,
  homedir: string,
): Cli {
  if (argv[0] === "--index-only") {
    if (argv.length !== 2 && argv.length !== 3) throw new UsageError(USAGE);
    const config = resolveConfig(argv[1], env, platform, homedir);
    const output = argv.length === 3 ? absolute(argv[2], homedir) : indexPathFor(config);
    return { mode: "index-only", config, output };
  }
  if (argv.length !== 1 || argv[0].startsWith("--")) throw new UsageError(USAGE);
  return { mode: "server", config: resolveConfig(argv[0], env, platform, homedir) };
}

export function repoHash(directory: string): string {
  return createHash("sha256").update(directory).digest("hex").slice(0, 32);
}

/** One index file per repo, named by hash of the absolute path (doesn't leak the path in the filename). */
export function indexPathFor(config: Pick<Config, "directory" | "indexDir">): string {
  return join(config.indexDir, `${repoHash(config.directory)}.json`);
}
