#!/usr/bin/env node
/**
 * codegraph-mcp (hardened fork)
 *
 * Privacy / security changes vs. upstream:
 *  - NO network access at runtime and no external binary: the repo is indexed in-process and
 *    its code is never executed.
 *  - The only subprocess is read-only `git`, run with an argument array (no shell) => no command
 *    injection via paths, and with a minimal environment (no tokens/secrets from your shell env).
 *  - The index is stored OUTSIDE the repository (~/.codegraph/indexes, mode 0600),
 *    so it can never be committed by accident.
 *
 * Module layout: src/ holds the layer folders clients, managers, engines, access, utilities and contracts.
 */

import os from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createFileLogger } from "../utilities/logger.ts";
import { type ShutdownReason, main } from "./cli.ts";

void main(process.argv.slice(2), {
  env: process.env,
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
