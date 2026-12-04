import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { type MainDeps, main } from "../src/cli.ts";
import { USAGE, indexPathFor, resolveConfig } from "../src/config.ts";
import { closeStores } from "../src/stores.ts";
import { IS_DARWIN, envFor, fileMode, installFakeBinary, readJson, tempDir, writeSampleRepo } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];

function deps(env: Record<string, string>, connect?: (s: Server) => Promise<void>) {
  const logs: string[] = [];
  const servers: Server[] = [];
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
  };
  return { d, logs, servers };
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
    const { d, logs, servers } = deps({ CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_REPO_ID: "r" });
    assert.equal(await main([repo], d), null);
    assert.equal(servers.length, 1);
    assert.deepEqual(logs, ["MCP Server CodeGraph (hardened) on stdio. indexer=builtin repo=r store=off"]);
  });

  test("--sync without a graph store writes the JSON index and says so", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const env = { CODEGRAPH_HOME: join(base, "home") };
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
