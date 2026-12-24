import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { indexPathFor } from "../src/access/index-access.ts";
import { USAGE } from "../src/clients/cli-args.ts";
import { type MainDeps, type ShutdownReason, main } from "../src/clients/cli.ts";
import { type Config, resolveConfig } from "../src/utilities/config.ts";
import type { LogFields, Logger } from "../src/utilities/logger.ts";
import { envFor, fileMode, readJson, tempDir, writeSampleRepo } from "./helpers.ts";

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
  return { base, repo, home, env: envFor(home) };
}

describe("main: usage", () => {
  for (const argv of [[], ["a", "b"], ["--index-only"], ["--help"]]) {
    test(`${JSON.stringify(argv)} prints usage and exits 1`, async () => {
      const { d, logs } = deps({});
      assert.equal(await main(argv, d), 1);
      assert.deepEqual(logs, [USAGE]);
    });
  }

  test("an invalid CODEGRAPH_INDEXER is a usage error", async () => {
    const { d, logs } = deps({ CODEGRAPH_INDEXER: "magic" });
    assert.equal(await main(["/tmp"], d), 1);
    assert.deepEqual(logs, ['CODEGRAPH_INDEXER must be "builtin" or unset, got "magic"']);
  });
});

describe("main: server mode", () => {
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
    const config = resolveConfig(repo, env, os.homedir());
    assert.ok(existsSync(indexPathFor(config)));
  });

  test("missing directory is fatal", async (t) => {
    const { base, env } = setup(t);
    const { d, logs, servers } = deps(env);
    assert.equal(await main([join(base, "nope")], d), 1);
    assert.deepEqual(logs, [`Fatal: Not a directory: ${join(base, "nope")}`]);
    assert.equal(servers.length, 0);
  });

  test("a file instead of a directory is fatal", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs } = deps(env);
    assert.equal(await main([join(repo, "README.md")], d), 1);
    assert.deepEqual(logs, [`Fatal: Not a directory: ${join(repo, "README.md")}`]);
  });

  test("asking for the removed binary indexer is fatal at startup (nothing served)", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs, servers, configs } = deps({ ...env, CODEGRAPH_INDEXER: "binary" });
    assert.equal(await main([repo], d), 1);
    assert.deepEqual(logs, ["The external binary indexer was removed: unset CODEGRAPH_INDEXER"]);
    assert.equal(servers.length, 0);
    assert.equal(configs.length, 0);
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
    const config = resolveConfig(repo, env, os.homedir());
    assert.ok(existsSync(indexPathFor(config)));
  });

  test("writes only the index file: no state, no store, no log events", async (t) => {
    const { repo, home } = setup(t);
    const env = envFor(home, { CODEGRAPH_BACKEND: "ladybug" });
    const { d, logs, logger } = deps(env);
    assert.equal(await main(["--index-only", repo], d), 0);
    const config = resolveConfig(repo, env, os.homedir());
    assert.deepEqual(readdirSync(config.indexDir), [basename(indexPathFor(config))]);
    assert.equal(existsSync(config.store?.dir as string), false);
    assert.deepEqual(logger.records, []);
    assert.deepEqual(logs, []);
  });

  test("indexer failure is fatal and leaves no output", async (t) => {
    const { base, repo, env } = setup(t);
    const out = join(base, "missing", "out.json");
    const { d, logs } = deps(env);
    assert.equal(await main(["--index-only", repo, out], d), 1);
    assert.match(logs[0], /^Fatal: ENOENT: /);
    assert.ok(!existsSync(out));
  });

  test("missing repo is fatal", async (t) => {
    const { base, env } = setup(t);
    const { d, logs } = deps(env);
    assert.equal(await main(["--index-only", join(base, "nope"), join(base, "o.json")], d), 1);
    assert.deepEqual(logs, [`Fatal: Not a directory: ${join(base, "nope")}`]);
  });
});

describe("main: not a directory", () => {
  for (const [kind, path] of [
    ["a missing path", "nope"],
    ["a regular file", "repo/README.md"],
  ]) {
    for (const flags of [[], ["--sync"], ["--index-only"]]) {
      test(`${flags[0] ?? "server start"} on ${kind} fails with one message and creates nothing`, async (t) => {
        const { base, home, env } = setup(t);
        const target = join(base, path);
        const { d, logs } = deps(env);
        assert.equal(await main([...flags, target], d), 1);
        assert.deepEqual(logs, [`Fatal: Not a directory: ${target}`]);
        assert.equal(existsSync(home), false);
      });
    }
  }
});

describe("main: builtin indexer", () => {
  test("server starts and reports indexer/store state", async (t) => {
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
      /^Indexed .* as "repo" in \d+ms: files=2 entities=9; no graph store configured \(JSON only\)$/,
    );
    assert.ok(existsSync(indexPathFor(resolveConfig(repo, env, os.homedir()))));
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

  // Not observable on the built process: exiting releases the read-only database either way.
  test("shutdown closes the store a tool call opened", async (t) => {
    const { repo, home } = setup(t);
    t.after(() => closeStores());
    const env = envFor(home, { CODEGRAPH_BACKEND: "ladybug" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { d, shutdown } = deps(env, (server) => server.connect(serverTransport));
    await main([repo], d);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientTransport);
    t.after(() => client.close());
    await client.callTool({ name: "find_entity", arguments: { name: "foo" } });
    const config = resolveConfig(repo, env, os.homedir());
    assert.ok(config.store);
    const store = await openStore(config.store); // the cached instance the tool call used
    const close = t.mock.method(store, "close");
    await shutdown[0]("SIGTERM");
    assert.equal(close.mock.callCount(), 1);
    assert.notEqual(await openStore(config.store), store, "the closed store is not handed out again");
  });

  test("--sync loads the store and reports counts", async (t) => {
    const { repo, home } = setup(t);
    t.after(() => closeStores());
    const { d, logs } = deps(envFor(home, { CODEGRAPH_BACKEND: "ladybug" }));
    assert.equal(await main(["--sync", repo], d), 0);
    // 2 folders (root, src) + 2 files + 9 entities.
    assert.match(logs[0], /^Indexed .* in \d+ms: files=2 entities=9; ladybug nodes=13 rels=\{/);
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

  test("server.start reports store and level; server.stop closes the logger", async (t) => {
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
        fields: { store: "off", logLevel: "info", logDir: join(base, "home", "logs") },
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

  test("a ladybug store is reported by its kind", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const lb = deps(builtinEnv(base, { CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LOG_LEVEL: "debug" }));
    await main([repo], lb.d);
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
    const { d, logger } = deps(env);
    assert.equal(await main([join(repo, "README.md")], d), 1);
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

    const failing = deps(builtinEnv(base));
    assert.equal(await main(["--sync", join(base, "nope")], failing.d), 1);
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

  test("--sync reports the exact text and event fields, with and without a store", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    t.after(() => closeStores());
    const plain = deps(builtinEnv(base));
    assert.equal(await main(["--sync", repo], plain.d), 0);
    assert.equal(plain.logs.length, 1);
    assert.equal(
      plain.logs[0].replace(/in \d+ms/, "in Nms"),
      `Indexed ${repo} as "r" in Nms: files=2 entities=9; no graph store configured (JSON only)`,
    );
    assert.deepEqual(
      plain.logger.records.map((r) => [r.level, r.event, Object.keys(r.fields)]),
      [
        ["info", "index.build", ["files", "entities", "ms", "rssMB"]],
        ["info", "sync", ["status", "reason", "ms"]],
      ],
    );
    const stored = deps(builtinEnv(base, { CODEGRAPH_BACKEND: "ladybug" }));
    assert.equal(await main(["--sync", repo], stored.d), 0);
    assert.match(
      stored.logs[0],
      /^Indexed .* as "r" in \d+ms: files=2 entities=9; ladybug nodes=13 rels=\{("[A-Z_]+":\d+,?)+\}$/,
    );
    assert.deepEqual(
      stored.logger.records.map((r) => [r.level, r.event, Object.keys(r.fields)]),
      [
        ["info", "index.build", ["files", "entities", "ms", "rssMB"]],
        ["info", "store.open", ["kind", "ms"]],
        ["info", "store.reload", ["ms", "nodes", "rels"]],
        ["info", "sync", ["status", "reason", "ms", "nodes", "rels"]],
      ],
    );
  });

  test("--index-only closes the logger, also when the indexer fails", async (t) => {
    const { base, repo, env } = setup(t);
    const ok = deps(env);
    assert.equal(await main(["--index-only", repo, join(base, "o.json")], ok.d), 0);
    assert.equal(ok.logger.closed, 1);
    const bad = deps(env);
    assert.equal(await main(["--index-only", repo, join(base, "missing", "p.json")], bad.d), 1);
    assert.equal(bad.logger.closed, 1);
  });
});

describe("main: order of effects", () => {
  /** deps() that also appends every observable startup and shutdown effect to one ordered list. */
  function ordered(env: Record<string, string>, connect: () => Promise<void> = async () => {}) {
    const steps: string[] = [];
    const base = deps(env, async () => {
      steps.push("connect");
      await connect();
    });
    const { createLogger, onShutdown, log } = base.d;
    const { event, close } = base.logger;
    base.logger.event = (level, name, fields) => {
      steps.push(name);
      event(level, name, fields);
    };
    base.logger.close = () => {
      steps.push("logger.close");
      close();
    };
    base.d.createLogger = (config) => {
      steps.push("createLogger");
      return createLogger(config);
    };
    base.d.onShutdown = (handler) => {
      steps.push("onShutdown");
      onShutdown(handler);
    };
    base.d.log = (line) => {
      steps.push("log");
      log(line);
    };
    return { ...base, steps };
  }

  /** Opens the store main will reuse and records when it is closed. */
  async function watchStore(
    t: { mock: typeof import("node:test").mock },
    repo: string,
    env: Record<string, string>,
    steps: string[],
  ) {
    const config = resolveConfig(repo, env, os.homedir());
    assert.ok(config.store);
    const store = await openStore(config.store);
    const close = store.close.bind(store);
    t.mock.method(store, "close", async () => {
      steps.push("store.close");
      await close();
    });
  }

  test("server start: logger, shutdown handler, connect, server.start, banner", async (t) => {
    const { repo, env } = setup(t);
    const { d, logger, steps } = ordered(env);
    assert.equal(await main([repo], d), null);
    assert.deepEqual(steps, ["createLogger", "onShutdown", "connect", "server.start", "log"]);
    assert.equal(logger.closed, 0);
  });

  test("server on a missing directory: the logger closes before the error, nothing is registered", async (t) => {
    const { base, env } = setup(t);
    const { d, steps } = ordered(env);
    assert.equal(await main([join(base, "nope")], d), 1);
    assert.deepEqual(steps, ["createLogger", "logger.close", "log"]);
  });

  test("a rejected connect: the handler is registered, then the logger closes before the error", async (t) => {
    const { repo, env } = setup(t);
    const { d, logs, steps } = ordered(env, async () => {
      throw new Error("down");
    });
    assert.equal(await main([repo], d), 1);
    assert.deepEqual(steps, ["createLogger", "onShutdown", "connect", "logger.close", "log"]);
    assert.deepEqual(logs, ["Fatal: down"]);
  });

  test("--sync closes the store, then the logger once, then logs the summary", async (t) => {
    const { repo, home } = setup(t);
    t.after(() => closeStores());
    const env = envFor(home, { CODEGRAPH_BACKEND: "ladybug" });
    const { d, steps } = ordered(env);
    await watchStore(t, repo, env, steps);
    assert.equal(await main(["--sync", repo], d), 0);
    assert.deepEqual(steps, [
      "createLogger",
      "index.build",
      "store.reload",
      "sync",
      "store.close",
      "logger.close",
      "log",
    ]);
  });

  test("shutdown logs server.stop, closes the logger, then closes the store", async (t) => {
    const { repo, home } = setup(t);
    t.after(() => closeStores());
    const env = envFor(home, { CODEGRAPH_BACKEND: "ladybug" });
    const { d, shutdown, steps } = ordered(env);
    assert.equal(await main([repo], d), null);
    await watchStore(t, repo, env, steps);
    steps.length = 0;
    await shutdown[0]("SIGINT");
    assert.deepEqual(steps, ["server.stop", "logger.close", "store.close"]);
  });
});
