import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { type MainDeps, type ShutdownReason, main } from "../src/cli.ts";
import { type Config, USAGE, indexPathFor, resolveConfig } from "../src/config.ts";
import type { LogFields, Logger } from "../src/logger.ts";
import { closeStores } from "../src/stores.ts";
import { IS_DARWIN, envFor, fileMode, installFakeBinary, readJson, tempDir, writeSampleRepo } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];

type Rec = { level: string; event: string; fields: LogFields };

/** Fake logger that records every event and counts close() calls. */
function recorder() {
  const records: Rec[] = [];
  const logger = {
    level: "info",
    records,
    closed: 0,
    event(level: string, event: string, fields: LogFields = {}) {
      records.push({ level, event, fields });
    },
    close() {
      logger.closed++;
    },
  };
  return logger as Logger & { records: Rec[]; closed: number };
}

function deps(env: Record<string, string>, connect?: (s: Server) => Promise<void>) {
  const logs: string[] = [];
  const servers: Server[] = [];
  const logger = recorder();
  const configs: Config[] = [];
  const shutdown: Array<(r: ShutdownReason) => Promise<void>> = [];
  const d: MainDeps = {
    env,
    platform: process.platform,
    homedir: os.homedir(),
    log: (line) => logs.push(line),
    connect:
      connect ??
      (async (server) => {
        servers.push(server);
      }),
    createLogger: (config) => {
      configs.push(config);
      return logger;
    },
    onShutdown: (h) => {
      shutdown.push(h);
    },
  };
  return { d, logs, servers, logger, configs, shutdown };
}

function setup(t: TestContext) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const fake = installFakeBinary(home);
  return { base, repo, home, fake, env: envFor(home, fake) };
}

describe("main: usage", () => {
  for (const argv of [[], ["a", "b"], ["--index-only"], ["--help"]]) {
    test(`${JSON.stringify(argv)} prints usage and exits 1`, async () => {
      const { d, logs } = deps({});
      assert.equal(await main(argv, d), 1);
      assert.deepEqual(logs, [USAGE]);
    });
  }

  test("invalid timeout env is a usage error", async () => {
    const { d, logs } = deps({ CODEGRAPH_INDEX_TIMEOUT_MS: "soon" });
    assert.equal(await main(["/tmp"], d), 1);
    assert.deepEqual(logs, ['CODEGRAPH_INDEX_TIMEOUT_MS must be a positive integer, got "soon"']);
  });
});

describe("main: server mode", () => {
  test("starts, connects and reports sandbox state", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs, servers } = deps(env);
    assert.equal(await main([repo], d), null);
    assert.equal(servers.length, 1);
    assert.deepEqual(logs, [`MCP Server CodeGraph (hardened) on stdio. sandbox=${IS_DARWIN ? "on" : "off"}`]);
  });

  test("sandbox=on is reported on darwin", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs } = deps(env);
    assert.equal(await main([repo], { ...d, platform: "darwin" }), null);
    assert.deepEqual(logs, ["MCP Server CodeGraph (hardened) on stdio. sandbox=on"]);
  });

  test("CODEGRAPH_SANDBOX=0 is reported", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs } = deps({ ...env, CODEGRAPH_SANDBOX: "0" });
    await main([repo], d);
    assert.deepEqual(logs, ["MCP Server CodeGraph (hardened) on stdio. sandbox=off"]);
  });

  test("the connected server answers tool calls for the given repo", async (t) => {
    const { repo, env } = setup(t);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { d } = deps(env, (server) => server.connect(serverTransport));
    await main([repo], d);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientTransport);
    t.after(() => client.close());
    const r = (await client.callTool({ name: "index", arguments: {} })) as { isError?: boolean };
    assert.notEqual(r.isError, true);
    const config = resolveConfig(repo, env, process.platform, os.homedir());
    assert.ok(existsSync(indexPathFor(config)));
  });

  test("missing directory is fatal, before the binary is checked", async (t) => {
    const { base, env } = setup(t);
    const { d, logs, servers } = deps({ ...env, CODEGRAPH_BINARY: join(base, "absent") });
    assert.equal(await main([join(base, "nope")], d), 1);
    assert.deepEqual(logs, [`Fatal: Not a directory: ${join(base, "nope")}`]);
    assert.equal(servers.length, 0);
  });

  test("a file instead of a directory is fatal", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs } = deps(env);
    assert.equal(await main([join(repo, "lib.rs")], d), 1);
    assert.deepEqual(logs, [`Fatal: Not a directory: ${join(repo, "lib.rs")}`]);
  });

  test("bad binary is fatal at startup (fail fast, nothing served)", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs, servers } = deps({ ...env, CODEGRAPH_BINARY_SHA256: "f".repeat(64) });
    assert.equal(await main([repo], d), 1);
    assert.match(logs[0], /^Fatal: graph binary SHA-256 mismatch\./);
    assert.equal(servers.length, 0);
  });

  test("missing binary is fatal at startup", async (t) => {
    const { repo, base, env } = setup(t);
    const { d, logs } = deps({ ...env, CODEGRAPH_BINARY: join(base, "absent") });
    assert.equal(await main([repo], d), 1);
    assert.match(logs[0], /^Fatal: graph binary not found at /);
  });

  test("transport failure is fatal", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs } = deps(env, async () => {
      throw "transport down";
    });
    assert.equal(await main([repo], d), 1);
    assert.deepEqual(logs, ["Fatal: transport down"]);
  });
});

describe("main: --index-only", () => {
  test("writes to an explicit output with mode 0600 and exits 0", async (t) => {
    const { base, repo, env } = setup(t);
    const out = join(base, "out.json");
    const { d, logs } = deps(env);
    assert.equal(await main(["--index-only", repo, out], d), 0);
    assert.deepEqual(logs, []);
    assert.equal(fileMode(out), 0o600);
    assert.equal((readJson(out) as { path: string }).path, repo);
  });

  test("without output writes where the server reads", async (t) => {
    const { repo, env } = setup(t);
    const { d } = deps(env);
    assert.equal(await main(["--index-only", repo], d), 0);
    const config = resolveConfig(repo, env, process.platform, os.homedir());
    assert.ok(existsSync(indexPathFor(config)));
  });

  test("indexer failure is fatal and leaves no output", async (t) => {
    const { base, repo, env, fake } = setup(t);
    fake.setBehavior({ mode: "fail" });
    const out = join(base, "out.json");
    const { d, logs } = deps(env);
    assert.equal(await main(["--index-only", repo, out], d), 1);
    assert.match(logs[0], /^Fatal: indexer failed: /);
    assert.ok(!existsSync(out));
  });

  test("missing repo is fatal", async (t) => {
    const { base, env } = setup(t);
    const { d, logs } = deps(env);
    assert.equal(await main(["--index-only", join(base, "nope"), join(base, "o.json")], d), 1);
    assert.deepEqual(logs, [`Fatal: Not a directory: ${join(base, "nope")}`]);
  });
});

describe("main: builtin indexer", () => {
  test("server starts without any binary and reports indexer/store state", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const { d, logs, servers } = deps({
      CODEGRAPH_HOME: join(base, "home"),
      CODEGRAPH_REPO_ID: "r",
      CODEGRAPH_BACKEND: "none",
    });
    assert.equal(await main([repo], d), null);
    assert.equal(servers.length, 1);
    assert.deepEqual(logs, ["MCP Server CodeGraph (hardened) on stdio. indexer=builtin repo=r store=off"]);
  });

  test("--sync without a graph store writes the JSON index and says so", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const env = { CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_BACKEND: "none" };
    const { d, logs } = deps(env);
    assert.equal(await main(["--sync", repo], d), 0);
    assert.match(
      logs[0],
      /^Indexed .* as "repo" in \d+ms: files=1 entities=4; no graph store configured \(JSON only\)$/,
    );
    assert.ok(existsSync(indexPathFor(resolveConfig(repo, env, process.platform, os.homedir()))));
  });
});

describe("main: with an embedded graph store", () => {
  test("builtin server reports the store kind", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const env = { CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_REPO_ID: "r", CODEGRAPH_BACKEND: "ladybug" };
    const { d, logs } = deps(env);
    assert.equal(await main([repo], d), null);
    assert.deepEqual(logs, ["MCP Server CodeGraph (hardened) on stdio. indexer=builtin repo=r store=ladybug"]);
  });

  test("--sync with a binary indexer loads the store and reports counts", async (t) => {
    const { repo, home, fake } = setup(t);
    t.after(() => closeStores());
    const env = envFor(home, fake, { CODEGRAPH_BACKEND: "ladybug" });
    const { d, logs } = deps(env);
    assert.equal(await main(["--sync", repo], d), 0);
    assert.match(logs[0], /^Indexed .* in \d+ms: files=\? entities=\?; ladybug nodes=\d+ rels=\{/);
  });
});

describe("main: logging", () => {
  const builtinEnv = (base: string, extra: Record<string, string> = {}) => ({
    CODEGRAPH_HOME: join(base, "home"),
    CODEGRAPH_REPO_ID: "r",
    CODEGRAPH_BACKEND: "none",
    ...extra,
  });

  test("the logger is built from the resolved config; a usage error never creates one", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const { d, configs } = deps(builtinEnv(base, { CODEGRAPH_LOG_DIR: join(base, "lg") }));
    await main([repo], d);
    assert.equal(configs.length, 1);
    assert.equal(configs[0].logDir, join(base, "lg"));
    const usage = deps({});
    await main([], usage.d);
    assert.equal(usage.configs.length, 0);
  });

  test("server.start reports indexer, store and level; server.stop closes the logger", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { d, logger } = deps(builtinEnv(base), (server) => server.connect(serverTransport));
    assert.equal(await main([repo], d), null);
    assert.deepEqual(logger.records, [
      {
        level: "info",
        event: "server.start",
        fields: { indexer: "builtin", store: "off", logLevel: "info", logDir: join(base, "home", "logs") },
      },
    ]);
    assert.equal(logger.closed, 0, "the logger lives as long as the server");
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientTransport);
    await client.callTool({ name: "find_entity", arguments: { name: "x" } });
    await client.close();
    for (let i = 0; i < 100 && logger.closed === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(logger.closed, 1);
    assert.deepEqual(
      logger.records.map((r) => r.event),
      ["server.start", "tool.call", "error", "tool.result", "server.stop"],
    );
  });

  test("shutdown (stdin end, SIGTERM) logs server.stop once and closes the logger; later close is a no-op", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const { d, logger, servers, shutdown } = deps(builtinEnv(base));
    assert.equal(await main([repo], d), null);
    assert.equal(shutdown.length, 1);
    await shutdown[0]("stdin");
    await shutdown[0]("SIGTERM");
    servers[0].onclose?.();
    assert.equal(logger.closed, 1);
    const stops = logger.records.filter((r) => r.event === "server.stop");
    assert.deepEqual(stops, [{ level: "info", event: "server.stop", fields: { reason: "stdin" } }]);
  });

  test("a binary-indexer server reports its indexer and a ladybug store its kind", async (t) => {
    const { repo, env } = setup(t);
    const bin = deps(env);
    await main([repo], bin.d);
    assert.equal(bin.logger.records[0].fields.indexer, "binary");

    const base = tempDir(t);
    const repo2 = join(base, "repo");
    writeSampleRepo(repo2);
    const lb = deps(builtinEnv(base, { CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LOG_LEVEL: "debug" }));
    await main([repo2], lb.d);
    assert.equal(lb.logger.records[0].fields.store, "ladybug");
  });

  test("a store opened by a tool call is logged through the server's logger", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    t.after(() => closeStores());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { d, logger } = deps(builtinEnv(base, { CODEGRAPH_BACKEND: "ladybug" }), (server) =>
      server.connect(serverTransport),
    );
    await main([repo], d);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientTransport);
    t.after(() => client.close());
    await client.callTool({ name: "find_entity", arguments: { name: "foo" } });
    assert.ok(logger.records.some((r) => r.event === "store.open"));
  });

  test("a fatal start closes the logger and never logs server.start", async (t) => {
    const { repo, env } = setup(t);
    const { d, logger } = deps({ ...env, CODEGRAPH_BINARY_SHA256: "f".repeat(64) });
    assert.equal(await main([repo], d), 1);
    assert.equal(logger.closed, 1);
    assert.deepEqual(logger.records, []);
    const failed = deps(env, async () => {
      throw "transport down";
    });
    assert.equal(await main([repo], failed.d), 1);
    assert.equal(failed.logger.closed, 1);
    assert.deepEqual(failed.logger.records, []);
  });

  test("--sync logs its events and closes the logger", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const { d, logger } = deps(builtinEnv(base, { CODEGRAPH_INDEXER: "builtin" }));
    assert.equal(await main(["--sync", repo], d), 0);
    assert.deepEqual(
      logger.records.map((r) => r.event),
      ["index.build", "sync"],
    );
    assert.equal(logger.closed, 1);

    const failing = deps(builtinEnv(base, { CODEGRAPH_INDEXER: "binary", CODEGRAPH_BINARY: join(base, "absent") }));
    assert.equal(await main(["--sync", repo], failing.d), 1);
    assert.ok(failing.logger.closed >= 1, "closed on failure too (close is idempotent)");
  });

  test("--sync with a store logs store.open through the same logger", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    t.after(() => closeStores());
    const { d, logger } = deps(builtinEnv(base, { CODEGRAPH_INDEXER: "builtin", CODEGRAPH_BACKEND: "ladybug" }));
    assert.equal(await main(["--sync", repo], d), 0);
    assert.deepEqual(
      logger.records.map((r) => r.event),
      ["index.build", "store.open", "store.reload", "sync"],
    );
  });

  test("--index-only closes the logger, also when the indexer fails", async (t) => {
    const { base, repo, env, fake } = setup(t);
    const ok = deps(env);
    assert.equal(await main(["--index-only", repo, join(base, "o.json")], ok.d), 0);
    assert.equal(ok.logger.closed, 1);
    fake.setBehavior({ mode: "fail" });
    const bad = deps(env);
    assert.equal(await main(["--index-only", repo, join(base, "p.json")], bad.d), 1);
    assert.equal(bad.logger.closed, 1);
  });
});
