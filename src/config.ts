import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, normalize, resolve } from "node:path";
import type { StoreConfig } from "./stores.ts";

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

export type Neo4jConfig = { uri: string; user: string; password: string; database: string };

export type Config = {
  /** Absolute, normalized path of the repository to index. */
  directory: string;
  /** Logical repository id (CODEGRAPH_REPO_ID, default: directory basename). Part of every node id. */
  repoId: string;
  /** "builtin" (in-process TypeScript-compiler indexer, default) or "binary" (pinned external `graph`). */
  indexer: IndexerKind;
  /** Graph store (Neo4j or LadybugDB); undefined when none is configured (JSON index only). */
  store?: StoreConfig;
  /** CODEGRAPH_HOME: holds bin/, indexes/ and views/. */
  homeDir: string;
  binaryPath: string;
  expectedSha256: string;
  indexDir: string;
  viewsDir: string;
  useSandbox: boolean;
  timeoutMs: number;
};

export type Cli =
  | { mode: "server"; config: Config }
  | { mode: "index-only"; config: Config; output: string }
  | { mode: "sync"; config: Config };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Reads KEY=VALUE lines (comments and blanks ignored). Missing file: empty object. */
export function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line
      .slice(eq + 1)
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * Neo4j settings: process env first, then $CODEGRAPH_HOME/neo4j.env (keeps the password out
 * of MCP client configs). Only loopback hosts are accepted unless CODEGRAPH_NEO4J_ALLOW_REMOTE=1,
 * so the graph (entity names, paths) never leaves the machine by accident.
 */
export function resolveNeo4j(env: Record<string, string | undefined>, homeDir: string): Neo4jConfig | undefined {
  const file = readEnvFile(join(homeDir, "neo4j.env"));
  const get = (k: string) => env[k] ?? file[k];
  const password = get("NEO4J_PASSWORD");
  if (!password) return undefined;
  const uri = get("NEO4J_URI") ?? "bolt://127.0.0.1:7707";
  let host: string;
  try {
    host = new URL(uri).hostname;
  } catch {
    throw new UsageError(`NEO4J_URI is not a valid URI: "${uri}"`);
  }
  if (!LOOPBACK_HOSTS.has(host) && get("CODEGRAPH_NEO4J_ALLOW_REMOTE") !== "1") {
    throw new UsageError(`NEO4J_URI host "${host}" is not loopback; set CODEGRAPH_NEO4J_ALLOW_REMOTE=1 to allow it`);
  }
  return { uri, user: get("NEO4J_USER") ?? "neo4j", password, database: get("NEO4J_DATABASE") ?? "neo4j" };
}

export const BACKENDS = ["neo4j", "ladybug", "none"] as const;

/**
 * Graph store from CODEGRAPH_BACKEND: "neo4j" (needs NEO4J_PASSWORD), "ladybug" (embedded,
 * files under CODEGRAPH_LADYBUG_DIR or $CODEGRAPH_HOME/ladybug) or "none". Unset: Neo4j when a
 * password is configured, otherwise none (JSON index only).
 */
export function resolveStore(
  env: Record<string, string | undefined>,
  homeDir: string,
  userHome: string = homeDir,
): StoreConfig | undefined {
  const backend = env.CODEGRAPH_BACKEND;
  if (backend !== undefined && !(BACKENDS as readonly string[]).includes(backend)) {
    throw new UsageError(`CODEGRAPH_BACKEND must be one of ${BACKENDS.join(", ")}, got "${backend}"`);
  }
  if (backend === "none") return undefined;
  if (backend === "ladybug") {
    return { kind: "ladybug", dir: absolute(env.CODEGRAPH_LADYBUG_DIR ?? join(homeDir, "ladybug"), userHome) };
  }
  const neo4j = resolveNeo4j(env, homeDir);
  if (!neo4j && backend === "neo4j") {
    throw new UsageError("CODEGRAPH_BACKEND=neo4j needs NEO4J_PASSWORD (env or $CODEGRAPH_HOME/neo4j.env)");
  }
  return neo4j ? { kind: "neo4j", neo4j } : undefined;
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
