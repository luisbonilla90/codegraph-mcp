#!/usr/bin/env node
/**
 * mcp-server-codegraph (hardened fork)
 *
 * Privacy / security changes vs. upstream:
 *  - NO network access at runtime: the `graph` binary is never downloaded by the server.
 *    It must be installed once (scripts/install-binary.sh) and is verified by SHA-256
 *    before every execution. Mismatch => refuse to run.
 *  - The binary is executed with execFile (no shell) => no command injection via paths.
 *  - On macOS the binary runs inside sandbox-exec with network denied and file writes
 *    restricted to the index directory (disable with CODEGRAPH_SANDBOX=0).
 *  - The index is stored OUTSIDE the repository (~/.codegraph/indexes, mode 0600),
 *    so it can never be committed by accident.
 *  - Minimal environment passed to the binary (no tokens/secrets from your shell env).
 *
 * Module layout: config (CLI/env) · binary (verification) · sandbox (profile) ·
 * mirror (filtered view) · indexer (run binary, write index) · graph (queries) ·
 * server (MCP tools) · cli (entry point).
 */

import os from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type ShutdownReason, main } from "./cli.ts";
import { createFileLogger } from "./logger.ts";

void main(process.argv.slice(2), {
  env: process.env,
  platform: process.platform,
  homedir: os.homedir(),
  log: (line) => console.error(line),
  connect: (server) => server.connect(new StdioServerTransport()),
  createLogger: (config) => createFileLogger({ dir: config.logDir, level: config.logLevel, repo: config.repoId }),
  onShutdown: (handler) => {
    const exitAfter = (reason: ShutdownReason, code: number) => () => {
      handler(reason).then(
        () => process.exit(code),
        () => process.exit(code),
      );
    };
    process.stdin.once("end", exitAfter("stdin", 0));
    process.stdin.once("close", exitAfter("stdin", 0));
    process.once("SIGINT", exitAfter("SIGINT", 130));
    process.once("SIGTERM", exitAfter("SIGTERM", 143));
  },
}).then((code) => {
  if (code !== null) process.exit(code);
});
