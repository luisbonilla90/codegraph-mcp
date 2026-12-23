import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, join, normalize, resolve } from "node:path";
import { UsageError } from "./contracts/errors.ts";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";

export const USAGE = [
  "Usage: codegraph-mcp <directory>",
  "       codegraph-mcp --index-only <directory> [<output.json>]",
  "       codegraph-mcp --sync <directory>",
].join("\n");

export type StoreConfig = { kind: "ladybug"; dir: string };

export type Config = {
  /** Absolute, normalized path of the repository to index. */
  directory: string;
  /** Logical repository id (CODEGRAPH_REPO_ID, default: directory basename). Part of every node id. */
  repoId: string;
  /** Graph store (LadybugDB); undefined with CODEGRAPH_BACKEND=none (JSON index only). */
  store?: StoreConfig;
  /** CODEGRAPH_HOME: holds indexes/, ladybug/ and logs/. */
  homeDir: string;
  indexDir: string;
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

export function resolveConfig(directoryArg: string, env: Record<string, string | undefined>, homedir: string): Config {
  const homeDir = absolute(env.CODEGRAPH_HOME ?? "~/.codegraph", homedir);
  const indexer = env.CODEGRAPH_INDEXER;
  if (indexer === "binary") {
    throw new UsageError("The external binary indexer was removed: unset CODEGRAPH_INDEXER");
  }
  if (indexer !== undefined && indexer !== "builtin") {
    throw new UsageError(`CODEGRAPH_INDEXER must be "builtin" or unset, got "${indexer}"`);
  }
  const logLevel = env.CODEGRAPH_LOG_LEVEL ?? "info";
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) {
    throw new UsageError(`CODEGRAPH_LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}, got "${logLevel}"`);
  }
  const directory = canonical(absolute(directoryArg, homedir));
  return {
    directory,
    repoId: env.CODEGRAPH_REPO_ID || basename(directory) || "root",
    store: resolveStore(env, homeDir, homedir),
    homeDir,
    indexDir: join(homeDir, "indexes"),
    logDir: absolute(env.CODEGRAPH_LOG_DIR ?? join(homeDir, "logs"), homedir),
    logLevel: logLevel as LogLevel,
    ...(env.CODEGRAPH_BASE_BRANCH ? { baseBranch: env.CODEGRAPH_BASE_BRANCH } : {}),
  };
}

export function parseCli(argv: readonly string[], env: Record<string, string | undefined>, homedir: string): Cli {
  if (argv[0] === "--index-only") {
    if (argv.length !== 2 && argv.length !== 3) throw new UsageError(USAGE);
    const config = resolveConfig(argv[1], env, homedir);
    const output = argv.length === 3 ? absolute(argv[2], homedir) : indexPathFor(config);
    return { mode: "index-only", config, output };
  }
  if (argv[0] === "--sync") {
    if (argv.length !== 2) throw new UsageError(USAGE);
    return { mode: "sync", config: resolveConfig(argv[1], env, homedir) };
  }
  if (argv.length !== 1 || argv[0].startsWith("--")) throw new UsageError(USAGE);
  return { mode: "server", config: resolveConfig(argv[0], env, homedir) };
}

export function repoHash(directory: string): string {
  return createHash("sha256").update(directory).digest("hex").slice(0, 32);
}

/** One index file per repo, named by hash of the absolute path (doesn't leak the path in the filename). */
export function indexPathFor(config: Pick<Config, "directory" | "indexDir">): string {
  return join(config.indexDir, `${repoHash(config.directory)}.json`);
}
