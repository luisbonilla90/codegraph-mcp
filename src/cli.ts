import { existsSync, statSync } from "node:fs";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { verifyBinary } from "./binary.ts";
import { type Config, UsageError, parseCli } from "./config.ts";
import { runIndexer } from "./indexer.ts";
import { type Logger, NOOP_LOGGER, logEvent } from "./logger.ts";
import { createServer } from "./server.ts";
import { closeStores, openStore } from "./stores.ts";
import { defaultSyncDeps, ensureFresh } from "./sync.ts";

export type MainDeps = {
  env: Record<string, string | undefined>;
  platform: string;
  homedir: string;
  log: (line: string) => void;
  /** Attaches the server to its transport (stdio in production). */
  connect: (server: Server) => Promise<void>;
  /** Builds the file logger for a resolved configuration. */
  createLogger: (config: Config) => Logger;
  /**
   * Registers the handler for process shutdown (stdin end/close, SIGINT, SIGTERM). The handler logs
   * server.stop, closes the logger and the stores; the caller then exits (0 / 130 / 143).
   */
  onShutdown: (handler: (reason: ShutdownReason) => Promise<void>) => void;
};

export type ShutdownReason = "stdin" | "SIGINT" | "SIGTERM";

/**
 * Entry point. Resolves to an exit code, or to `null` once the MCP server is up
 * (the process then stays alive serving stdio).
 */
export async function main(argv: readonly string[], deps: MainDeps): Promise<number | null> {
  let logger: Logger = NOOP_LOGGER;
  try {
    const cli = parseCli(argv, deps.env, deps.platform, deps.homedir);
    const { config } = cli;
    logger = deps.createLogger(config);

    if (cli.mode === "index-only") {
      await runIndexer(config, cli.output);
      logger.close();
      return 0;
    }

    if (cli.mode === "sync") {
      let r: Awaited<ReturnType<typeof ensureFresh>>;
      try {
        r = await ensureFresh(
          config,
          { force: true },
          { ...defaultSyncDeps, store: (c) => openStore(c, logger), logger },
        );
      } finally {
        await closeStores();
        logger.close();
      }
      const p = r.projection;
      const neo = p
        ? `${config.store?.kind} nodes=${p.nodes} rels=${JSON.stringify(p.relationships)}`
        : "no graph store configured (JSON only)";
      deps.log(
        `Indexed ${config.directory} as "${config.repoId}" in ${r.ms}ms: files=${r.files ?? "?"} entities=${r.entities ?? "?"}; ${neo}`,
      );
      return 0;
    }

    if (!existsSync(config.directory) || !statSync(config.directory).isDirectory()) {
      throw new Error(`Not a directory: ${config.directory}`);
    }
    const server = createServer(config, { store: (c) => openStore(c, logger), logger });
    let stopped = false;
    const stop = (reason: string): void => {
      if (stopped) return;
      stopped = true;
      logEvent(logger, "info", "server.stop", { reason });
      logger.close();
    };
    server.onclose = () => stop("transport-closed");
    deps.onShutdown(async (reason) => {
      stop(reason);
      await closeStores();
    });
    if (config.indexer === "binary") verifyBinary(config.binaryPath, config.expectedSha256); // fail fast; no network
    await deps.connect(server);
    logEvent(logger, "info", "server.start", {
      indexer: config.indexer,
      store: config.store?.kind ?? "off",
      logLevel: logger.level,
      logDir: config.logDir,
    });
    deps.log(
      config.indexer === "binary"
        ? `MCP Server CodeGraph (hardened) on stdio. sandbox=${config.useSandbox ? "on" : "off"}`
        : `MCP Server CodeGraph (hardened) on stdio. indexer=builtin repo=${config.repoId} store=${config.store?.kind ?? "off"}`,
    );
    return null; // the logger lives until the server closes
  } catch (error) {
    logger.close();
    if (error instanceof UsageError) {
      deps.log(error.message);
      return 1;
    }
    deps.log(`Fatal: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
