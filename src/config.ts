import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, join, normalize, resolve } from "node:path";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";

// SHA-256 of https://github.com/CartographAI/graph/releases/download/v0.1.0/graph
// (Mach-O arm64), verified 2026-11-17. Override only if you build/verify your own binary.
export const PINNED_BINARY_SHA256 = "bb6048a639c39a8f83cf8be5b5744289229843e7d39b7bffa04f4501ab9f1c8d";

export const DEFAULT_INDEX_TIMEOUT_MS = 10 * 60 * 1000;

export const USAGE = [
  "Usage: mcp-server-codegraph <directory>",
  "       mcp-server-codegraph --index-only <directory> [<output.json>]",
  "       mcp-server-codegraph --sync <directory>",
].join("\n");

export class UsageError extends Error {}

export type IndexerKind = "builtin" | "binary";

export type StoreConfig = { kind: "ladybug"; dir: string };

export type Config = {
  /** Absolute, normalized path of the repository to index. */
  directory: string;
  /** Logical repository id (CODEGRAPH_REPO_ID, default: directory basename). Part of every node id. */
  repoId: string;
  /** "builtin" (in-process TypeScript-compiler indexer, default) or "binary" (pinned external `graph`). */
  indexer: IndexerKind;
  /** Graph store (LadybugDB); undefined with CODEGRAPH_BACKEND=none (JSON index only). */
  store?: StoreConfig;
  /** CODEGRAPH_HOME: holds bin/, indexes/ and views/. */
  homeDir: string;
  binaryPath: string;
  expectedSha256: string;
  indexDir: string;
  viewsDir: string;
  useSandbox: boolean;
  timeoutMs: number;
  /** CODEGRAPH_LOG_DIR (default $CODEGRAPH_HOME/logs): absolute directory of the JSONL operational logs. */
  logDir: string;
  /** CODEGRAPH_LOG_LEVEL (default info). */
  logLevel: LogLevel;
  /** CODEGRAPH_BASE_BRANCH: base ref used by diff_vs_base when no explicit base is given. */
  baseBranch?: string;
};

export type Cli =
  | { mode: "server"; config: Config }
  | { mode: "index-only"; config: Config; output: string }
  | { mode: "sync"; config: Config };

export const BACKENDS = ["ladybug", "none"] as const;

/**
 * Graph store from CODEGRAPH_BACKEND: "ladybug" (default; embedded, files under
 * CODEGRAPH_LADYBUG_DIR or $CODEGRAPH_HOME/ladybug) or "none" (JSON index only).
 */
export function resolveStore(
  env: Record<string, string | undefined>,
  homeDir: string,
  userHome: string = homeDir,
): StoreConfig | undefined {
  const backend = env.CODEGRAPH_BACKEND ?? "ladybug";
  if (!(BACKENDS as readonly string[]).includes(backend)) {
    throw new UsageError(`CODEGRAPH_BACKEND must be one of ${BACKENDS.join(", ")}, got "${backend}"`);
  }
  if (backend === "none") return undefined;
  return { kind: "ladybug", dir: absolute(env.CODEGRAPH_LADYBUG_DIR ?? join(homeDir, "ladybug"), userHome) };
}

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
  const indexer = env.CODEGRAPH_INDEXER ?? "builtin";
  if (indexer !== "builtin" && indexer !== "binary") {
    throw new UsageError(`CODEGRAPH_INDEXER must be "builtin" or "binary", got "${indexer}"`);
  }
  const logLevel = env.CODEGRAPH_LOG_LEVEL ?? "info";
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) {
    throw new UsageError(`CODEGRAPH_LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}, got "${logLevel}"`);
  }
  const directory = canonical(absolute(directoryArg, homedir));
  return {
    directory,
    repoId: env.CODEGRAPH_REPO_ID || basename(directory) || "root",
    indexer,
    store: resolveStore(env, homeDir, homedir),
    homeDir,
    binaryPath: absolute(env.CODEGRAPH_BINARY ?? join(homeDir, "bin", "graph"), homedir),
    expectedSha256: (env.CODEGRAPH_BINARY_SHA256 ?? PINNED_BINARY_SHA256).toLowerCase(),
    indexDir: join(homeDir, "indexes"),
    viewsDir: join(homeDir, "views"),
    useSandbox: platform === "darwin" && env.CODEGRAPH_SANDBOX !== "0",
    timeoutMs,
    logDir: absolute(env.CODEGRAPH_LOG_DIR ?? join(homeDir, "logs"), homedir),
    logLevel: logLevel as LogLevel,
    ...(env.CODEGRAPH_BASE_BRANCH ? { baseBranch: env.CODEGRAPH_BASE_BRANCH } : {}),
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
  if (argv[0] === "--sync") {
    if (argv.length !== 2) throw new UsageError(USAGE);
    return { mode: "sync", config: resolveConfig(argv[1], env, platform, homedir) };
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
