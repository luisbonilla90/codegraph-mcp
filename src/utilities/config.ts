import { realpathSync } from "node:fs";
import { basename, join, normalize, resolve } from "node:path";
import { UsageError } from "../contracts/errors.ts";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";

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
  /** Set only for a worktree other than the configured root: its lock files are `<lockBase>*.lock`, outside indexDir. */
  lockBase?: string;
  /** CODEGRAPH_LOG_DIR (default $CODEGRAPH_HOME/logs): absolute directory of the JSONL operational logs. */
  logDir: string;
  /** CODEGRAPH_LOG_LEVEL (default info). */
  logLevel: LogLevel;
  /** CODEGRAPH_BASE_BRANCH: base ref used by diff_vs_base when no explicit base is given. */
  baseBranch?: string;
};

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

export function absolute(filepath: string, homedir: string): string {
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
