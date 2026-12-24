import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { UsageError } from "../contracts/errors.ts";
import { createManager, serverDeps } from "../managers/codegraph-manager.ts";
import type { Config } from "../utilities/config.ts";
import { type Logger, NOOP_LOGGER, logEvent } from "../utilities/logger.ts";
import { parseCli } from "./cli-args.ts";
import { createServer } from "./server.ts";

export type MainDeps = {
  env: Record<string, string | undefined>;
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
    const cli = parseCli(argv, deps.env, deps.homedir);
    const { config } = cli;
    logger = deps.createLogger(config);
    const services = serverDeps(logger);
    const manager = createManager(config, services);

    if (cli.mode === "index-only") {
      await manager.indexTo(cli.output);
      logger.close();
      return 0;
    }

    if (cli.mode === "sync") {
      let r: Awaited<ReturnType<typeof manager.index>>;
      try {
        r = await manager.index();
      } finally {
        await manager.close();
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

    manager.checkDirectory();
    const server = createServer(config, services);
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
      await manager.close();
    });
    await deps.connect(server);
    logEvent(logger, "info", "server.start", {
      store: config.store?.kind ?? "off",
      logLevel: logger.level,
      logDir: config.logDir,
    });
    deps.log(
      `MCP Server CodeGraph (hardened) on stdio. indexer=builtin repo=${config.repoId} store=${config.store?.kind ?? "off"}`,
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
