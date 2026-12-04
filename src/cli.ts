import { existsSync, statSync } from "node:fs";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { verifyBinary } from "./binary.ts";
import { UsageError, parseCli } from "./config.ts";
import { runIndexer } from "./indexer.ts";
import { createServer } from "./server.ts";
import { closeStores } from "./stores.ts";
import { ensureFresh } from "./sync.ts";

export type MainDeps = {
  env: Record<string, string | undefined>;
  platform: string;
  homedir: string;
  log: (line: string) => void;
  /** Attaches the server to its transport (stdio in production). */
  connect: (server: Server) => Promise<void>;
};

/**
 * Entry point. Resolves to an exit code, or to `null` once the MCP server is up
 * (the process then stays alive serving stdio).
 */
export async function main(argv: readonly string[], deps: MainDeps): Promise<number | null> {
  try {
    const cli = parseCli(argv, deps.env, deps.platform, deps.homedir);
    const { config } = cli;

    if (cli.mode === "index-only") {
      await runIndexer(config, cli.output);
      return 0;
    }

    if (cli.mode === "sync") {
      let r: Awaited<ReturnType<typeof ensureFresh>>;
      try {
        r = await ensureFresh(config, { force: true });
      } finally {
        await closeStores();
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
    if (config.indexer === "binary") {
      verifyBinary(config.binaryPath, config.expectedSha256); // fail fast; no download, no network
      await deps.connect(createServer(config));
      deps.log(`MCP Server CodeGraph (hardened) on stdio. sandbox=${config.useSandbox ? "on" : "off"}`);
      return null;
    }
    await deps.connect(createServer(config));
    deps.log(
      `MCP Server CodeGraph (hardened) on stdio. indexer=builtin repo=${config.repoId} store=${config.store?.kind ?? "off"}`,
    );
    return null;
  } catch (error) {
    if (error instanceof UsageError) {
      deps.log(error.message);
      return 1;
    }
    deps.log(`Fatal: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
