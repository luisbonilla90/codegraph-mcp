// End-to-end tests against the built artifact (dist/index.js) as a real child process
// speaking MCP over stdio — the way MCP clients run it. They exercise no internals, so
// they keep passing across any internal restructuring (workers, processes, caching).
// `npm test` builds first.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { indexPathFor, worktreeLocation } from "../src/access/index-access.ts";
import { resolveConfig } from "../src/utilities/config.ts";
import { ROOT, bodyOf, envFor, fileMode, gitRepo, readJson, tempDir, writeFiles, writeSampleRepo } from "./helpers.ts";

const run = promisify(execFile);
// A process that hangs (e.g. starts serving when it should have refused) fails fast instead of blocking the suite.
const CHILD_TIMEOUT_MS = 20_000;
const DIST = join(ROOT, "dist", "index.js");
const INDEX_REPO = join(ROOT, "scripts", "index-repo");

type TestContext = Parameters<typeof tempDir>[0];
type CallResult = { content: { type: string; text: string }[]; isError?: boolean };
type LogRecord = { event: string; level: string; pid: number; [field: string]: unknown };

function setup(t: TestContext) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, ...envFor(home) };
  return { base, repo, home, env };
}

async function runDist(args: string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await run(process.execPath, [DIST, ...args], { env, timeout: CHILD_TIMEOUT_MS });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

/** An MCP client on a new dist server process; closed when the test ends. */
async function connect(t: TestContext, repo: string, env: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [DIST, repo], env, stderr: "pipe" });
  const client = new Client({ name: "e2e", version: "0" });
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallResult;
  /** The parsed JSON of a tool call that must succeed. */
  const query = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    assert.notEqual(r.isError, true, r.content[0].text);
    return JSON.parse(bodyOf(r.content[0].text));
  };
  return { client, transport, stderr, call, query, pid: transport.pid as number };
}

/** The JSON Lines records under $CODEGRAPH_HOME/logs, in write order; none when nothing was logged. */
function readLog(home: string): LogRecord[] {
  const dir = join(home, "logs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), "utf-8").split("\n").filter(Boolean))
    .map((line) => JSON.parse(line) as LogRecord);
}

const eventsOf = (records: LogRecord[], pid: number) => records.filter((r) => r.pid === pid).map((r) => r.event);

/** Fails instead of hanging when `promise` does not settle in time. */
async function within<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  const timer = new AbortController();
  const timeout = sleep(ms, undefined, { signal: timer.signal }).then(() => {
    throw new Error(`timed out waiting for ${what}`);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    timer.abort();
  }
}

/**
 * A dist server spawned without the SDK client, so the test controls stdin and signals and sees every
 * byte of stdout. Resolves once the server is serving and the MCP handshake is done.
 */
async function spawnServer(t: TestContext, repo: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [DIST, repo], { env, stdio: "pipe" });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf-8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk) => {
    stderr += chunk;
  });
  const until = async (stream: NodeJS.ReadableStream, done: () => boolean, what: string) => {
    while (!done()) await within(once(stream, "data"), what);
  };
  const send = (message: Record<string, unknown>) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let id = 0;
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const expected = ++id;
    send({ id: expected, method, params });
    const reply = () =>
      stdout
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line))
        .find((message) => message.id === expected);
    await until(child.stdout, () => reply() !== undefined, `the reply to ${method}`);
    return reply();
  };

  await until(child.stderr, () => stderr.includes("MCP Server CodeGraph"), "the server to start");
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "e2e", version: "0" },
  });
  send({ method: "notifications/initialized" });
  return {
    child,
    request,
    send,
    pid: child.pid as number,
    output: () => stdout,
    exit: () => within(exited, "the server to exit"),
  };
}

/** Enough JavaScript that loading it into the graph store takes long enough to be interrupted. */
function writeBigRepo(root: string): void {
  const files: Record<string, string> = {};
  for (let f = 0; f < 60; f++) {
    files[`src/m${f}.js`] = Array.from({ length: 40 }, (_, i) => `export function f${f}_${i}() {}\n`).join("");
  }
  writeFiles(root, files);
}

const namesIn = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const locksIn = (home: string) => namesIn(join(home, "indexes")).filter((n) => n.endsWith(".lock"));
const buildsIn = (home: string) => namesIn(join(home, "ladybug")).filter((n) => n.startsWith(".build-"));

/** src/app.ts calls into src/lib/math.ts; one test reaches it through app.ts, the other imports it. */
const CALL_FILES = {
  "src/lib/math.ts": [
    "export function add(a: number, b: number) { return a + b; }",
    "export function double(a: number) { return add(a, a); }",
    "export function unused() { return 0; }",
    "",
  ].join("\n"),
  "src/app.ts": 'import { double } from "./lib/math.ts";\nexport function main() { return double(2); }\n',
  "test/app.test.ts": 'import { main } from "../src/app.ts";\nexport function checkMain() { return main(); }\n',
  "test/math.test.ts": 'import { add } from "../src/lib/math.ts";\nexport function checkAdd() { return add(1, 2); }\n',
};

/** The server trusts a freshness check for this long (CHECK_INTERVAL_MS). */
const FRESHNESS_MS = 2000;

test("dist is built", () => {
  assert.ok(existsSync(DIST), "run `npm run build` (npm test does it)");
});

describe("stdio server (dist/index.js)", { concurrency: true }, () => {
  test("full session: list tools, index, query, errors", async (t) => {
    const { repo, env } = setup(t);
    const { client, call, stderr } = await connect(t, repo, env);

    assert.deepEqual(client.getServerVersion(), { name: "codegraph-mcp", version: "0.4.0" });
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name),
      [
        "index",
        "list_file_entities",
        "list_entity_relationships",
        "find_entity",
        "impact",
        "dependencies",
        "estimate_change",
        "tests_for",
        "cypher_read",
        "diff_vs_base",
      ],
    );

    /** The answer without its `codegraph:` line. */
    const answer = async (name: string, args: Record<string, unknown>) => {
      const r = await call(name, args);
      return { ...r, content: r.content.map((c) => ({ ...c, text: bodyOf(c.text) })) };
    };
    assert.deepEqual(await answer("list_file_entities", { path: "nope.py" }), {
      content: [{ type: "text", text: "File not found: nope.py" }],
      isError: true,
    });
    const config = resolveConfig(repo, env, env.HOME);
    const indexed = await call("index");
    assert.equal(indexed.isError, undefined);
    assert.match(
      bodyOf(indexed.content[0].text),
      /^Indexed\.\nstdout: files=2 entities=9 Call=3 Reference=0 Inheritance=2 Implementation=0 Override=1 Import=0 MayCall=0 unresolvedCalls=0 externalCalls=1 skipped=0 ms=\d+\nstderr: $/,
    );
    const entities = JSON.parse(bodyOf((await call("list_file_entities", { path: "src/util.js" })).content[0].text));
    assert.deepEqual(entities, [
      { name: "foo", type: "Function", start: 0, end: 0 },
      { name: "bar", type: "Function", start: 1, end: 1 },
      { name: "Shape", type: "Class", start: 2, end: 2 },
      { name: "Circle", type: "Class", start: 3, end: 3 },
    ]);
    const rels = JSON.parse(
      bodyOf((await call("list_entity_relationships", { path: "src/util.js", name: "Circle" })).content[0].text),
    );
    assert.deepEqual(rels, [
      {
        type: "Inheritance",
        source: { name: "Circle", type: "Class", start: 3, end: 3, file: "src/util.js" },
        target: { name: "Shape", type: "Class", start: 2, end: 2, file: "src/util.js" },
        data: { count: 1 },
      },
    ]);
    assert.deepEqual(await answer("list_file_entities", { path: ".hidden/secret.py" }), {
      content: [{ type: "text", text: "Not indexed: .hidden/secret.py (excluded directory)" }],
      isError: true,
    });

    // Index lives outside the repo, private, named by hash.
    assert.equal(fileMode(indexPathFor(config)), 0o600);
    assert.ok(!existsSync(join(repo, "index.json")));
    assert.match(stderr.join(""), /MCP Server CodeGraph \(hardened\) on stdio\. indexer=builtin repo=repo store=off/);
  });

  test("concurrent requests over one stdio connection", async (t) => {
    const { repo, env } = setup(t);
    const { client } = await connect(t, repo, env);
    await client.callTool({ name: "index", arguments: {} });
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        client.callTool({ name: "list_file_entities", arguments: { path: "src/app.py" } }),
      ),
    );
    for (const r of results) assert.deepEqual(r, results[0]);
  });

  test("graph tools answer from the store and see an edit without an index call", async (t) => {
    const repo = gitRepo(t, CALL_FILES);
    const home = tempDir(t);
    const env = { ...setup(t).env, ...envFor(home, { CODEGRAPH_BACKEND: "ladybug" }) };
    const { call, query, pid } = await connect(t, repo.root, env);
    const math = "src/lib/math.ts";

    const found = await query("find_entity", { name: "double" });
    assert.deepEqual(
      found.map((e: Record<string, unknown>) => [e.qname, e.kind, e.file, e.start, e.fanIn, e.exported]),
      [["double", "Function", math, 1, 1, true]],
    );

    const impact = await query("impact", { path: math, name: "add" });
    assert.deepEqual(impact.byFile, [
      { file: math, entities: ["double"], minDistance: 1 },
      { file: "test/math.test.ts", entities: ["checkAdd"], minDistance: 1 },
      { file: "src/app.ts", entities: ["main (d2)"], minDistance: 2 },
      { file: "test/app.test.ts", entities: ["checkMain (d3)"], minDistance: 3 },
    ]);
    assert.deepEqual(impact.tests, ["test/math.test.ts", "test/app.test.ts"]);

    const dependencies = await query("dependencies", { path: "src/app.ts", name: "main" });
    assert.deepEqual(dependencies.byFile, [{ file: math, entities: ["double", "add (d2)"], minDistance: 1 }]);
    assert.deepEqual(dependencies.importsFiles, [math]);

    const estimate = await query("estimate_change", { targets: [{ path: math, name: "double" }] });
    assert.equal(estimate.signals.targets, 1);
    assert.equal(estimate.signals.directDependents, 1);
    assert.equal(estimate.signals.transitiveDependents, 2);
    assert.equal(estimate.signals.commits180d, 1);
    // Closest first: math.test.ts calls double itself.
    assert.deepEqual(estimate.testsToRun, ["test/math.test.ts", "test/app.test.ts"]);

    // Both tests reach the file; nothing calls `unused`, so only the direct importer is listed for it.
    assert.deepEqual((await query("tests_for", { path: math })).tests, ["test/math.test.ts", "test/app.test.ts"]);
    assert.deepEqual((await query("tests_for", { path: math, name: "unused" })).tests, ["test/math.test.ts"]);

    const rows = await query("cypher_read", {
      query:
        "MATCH (n:CodeNode) WHERE n.repo = $repo AND n.file = $file AND n.kind = 'Function' RETURN n.name AS name ORDER BY name",
      params: { file: math },
    });
    assert.deepEqual(rows, [{ name: "add" }, { name: "double" }, { name: "unused" }]);
    const write = await call("cypher_read", { query: "MATCH (n:CodeNode) DELETE n" });
    assert.equal(write.isError, true);
    assert.match(write.content[0].text, /DELETE/);
    assert.equal((await query("find_entity", { name: "add" })).length, 1);

    assert.equal(eventsOf(readLog(home), pid).filter((e) => e === "index.build").length, 1);
    appendFileSync(join(repo.root, math), "export function triple(a: number) { return add(a, double(a)); }\n");
    await sleep(FRESHNESS_MS + 100); // the one wait: until the last freshness check is no longer trusted
    const edited = await query("find_entity", { name: "triple" });
    assert.deepEqual(
      edited.map((e: Record<string, unknown>) => [e.qname, e.file, e.start]),
      [["triple", math, 3]],
    );
    assert.equal(eventsOf(readLog(home), pid).filter((e) => e === "index.build").length, 2);
  });

  test("a restarted server answers from the persisted index and store", async (t) => {
    const { repo, home, env } = setup(t);
    const debug = { ...env, CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LOG_LEVEL: "debug" };
    const first = await connect(t, repo, debug);
    const before = await first.query("find_entity", { name: "foo" });
    await first.client.close();
    assert.ok(eventsOf(readLog(home), first.pid).includes("index.build"));

    const second = await connect(t, repo, debug);
    assert.deepEqual(await second.query("find_entity", { name: "foo" }), before);
    const records = readLog(home).filter((r) => r.pid === second.pid);
    assert.deepEqual(
      records.map((r) => r.event),
      ["server.start", "tool.call", "store.open", "sync", "tool.result"],
    );
    assert.equal(records[3].status, "fresh");
  });

  for (const [backend, summary] of [
    ["ladybug", /ladybug nodes=13 rels=\{.*\}/],
    ["none", /no graph store configured \(JSON only\)/],
  ] as const) {
    test(`--sync (backend ${backend}) reports on stderr and the next server does not re-index`, async (t) => {
      const { repo, home, env } = setup(t);
      const debug = { ...env, CODEGRAPH_BACKEND: backend, CODEGRAPH_LOG_LEVEL: "debug" };
      const r = await runDist(["--sync", repo], debug);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, "");
      assert.match(
        r.stderr,
        new RegExp(`^Indexed ${repo} as "repo" in \\d+ms: files=2 entities=9; ${summary.source}\n$`),
      );

      const server = await connect(t, repo, debug);
      const tool = backend === "none" ? "list_file_entities" : "find_entity";
      const args = backend === "none" ? { path: "src/util.js" } : { name: "foo" };
      assert.ok((await server.query(tool, args)).length > 0);
      const events = eventsOf(readLog(home), server.pid);
      assert.ok(events.includes("sync"), "the server checked freshness");
      assert.ok(!events.includes("index.build"), "nothing re-indexed");
      assert.ok(!events.includes("store.reload"), "nothing reloaded");
    });
  }

  for (const [kind, path] of [
    ["a missing path", "nope"],
    ["a regular file", "README.md"],
  ]) {
    test(`--sync on ${kind} exits 1`, async (t) => {
      const { repo, env } = setup(t);
      const target = join(repo, path);
      assert.deepEqual(await runDist(["--sync", target], env), {
        code: 1,
        stdout: "",
        stderr: `Fatal: Not a directory: ${target}\n`,
      });
    });
  }

  for (const [reason, code, shutDown] of [
    ["SIGTERM", 143, (s) => s.child.kill("SIGTERM")],
    ["SIGINT", 130, (s) => s.child.kill("SIGINT")],
    ["stdin", 0, (s) => s.child.stdin.end()],
  ] as [string, number, (s: Awaited<ReturnType<typeof spawnServer>>) => void][]) {
    for (const storeOpen of [false, true]) {
      const state = storeOpen ? "with an open store" : "before any tool call";
      test(`shutdown by ${reason} ${state} exits ${code}`, async (t) => {
        const { repo, home, env } = setup(t);
        const server = await spawnServer(t, repo, { ...env, CODEGRAPH_BACKEND: "ladybug" });
        if (storeOpen) {
          const reply = await server.request("tools/call", { name: "find_entity", arguments: { name: "foo" } });
          assert.notEqual(reply.result.isError, true);
        }
        shutDown(server);
        assert.deepEqual(await server.exit(), [code, null]);
        const records = readLog(home);
        assert.equal(records.filter((r) => r.event === "server.start").length, 1);
        assert.deepEqual(
          records.filter((r) => r.event === "server.stop").map((r) => r.reason),
          [reason],
        );
        assert.equal(
          records.some((r) => r.event === "store.open"),
          storeOpen,
        );
        const files = existsSync(home) ? readdirSync(home, { recursive: true, encoding: "utf-8" }) : [];
        assert.deepEqual(
          files.filter((f) => f.endsWith(".lock")),
          [],
        );
      });
    }
  }

  for (const [reason, code, shutDown] of [
    ["SIGTERM", 143, (s) => s.child.kill("SIGTERM")],
    ["stdin", 0, (s) => s.child.stdin.end()],
  ] as [string, number, (s: Awaited<ReturnType<typeof spawnServer>>) => void][]) {
    test(`shutdown by ${reason} during the first index leaves no lock or build directory`, async (t) => {
      const { repo, home, env } = setup(t);
      writeBigRepo(repo);
      const ladybug = { ...env, CODEGRAPH_BACKEND: "ladybug" };
      const server = await spawnServer(t, repo, ladybug);
      server.send({ id: 99, method: "tools/call", params: { name: "find_entity", arguments: { name: "foo" } } });
      const deadline = Date.now() + 10_000;
      while (buildsIn(home).length === 0) {
        assert.ok(Date.now() < deadline, "timed out waiting for the store load to start");
        await sleep(2);
      }
      assert.equal(locksIn(home).length, 1, "the index lock is held during the load");
      shutDown(server);
      assert.deepEqual(await server.exit(), [code, null]);

      // The load really was interrupted: no reply to the call and no finished sync.
      assert.doesNotMatch(server.output(), /"id":99\b/);
      const events = eventsOf(readLog(home), server.pid);
      assert.ok(events.includes("server.stop"));
      assert.ok(!events.includes("sync"), "the sync did not finish");
      assert.deepEqual({ locks: locksIn(home), builds: buildsIn(home) }, { locks: [], builds: [] });

      const next = await connect(t, repo, ladybug);
      assert.equal((await next.query("find_entity", { name: "foo" })).length, 1);
    });
  }

  test("stdout carries only JSON-RPC messages", async (t) => {
    const { repo, env } = setup(t);
    const server = await spawnServer(t, repo, { ...env, CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LOG_LEVEL: "debug" });
    await server.request("tools/list");
    for (const [name, args] of [
      ["index", {}],
      ["find_entity", { name: "foo" }],
      ["cypher_read", { query: "MATCH (n) DELETE n" }],
      ["no_such_tool", {}],
    ]) {
      await server.request("tools/call", { name, arguments: args });
    }
    server.child.stdin.end();
    await server.exit();
    const lines = server.output().split("\n");
    assert.equal(lines.pop(), "", "stdout ends with a complete line");
    assert.deepEqual(
      lines.map((line) => [JSON.parse(line).jsonrpc, JSON.parse(line).id]),
      [1, 2, 3, 4, 5, 6].map((id) => ["2.0", id]),
    );
  });

  test("CODEGRAPH_LOG_LEVEL=debug logs a tool call's events in order", async (t) => {
    const { repo, home, env } = setup(t);
    const server = await spawnServer(t, repo, { ...env, CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LOG_LEVEL: "debug" });
    await server.request("tools/call", { name: "find_entity", arguments: { name: "foo" } });
    server.child.stdin.end();
    await server.exit();
    assert.deepEqual(eventsOf(readLog(home), server.pid), [
      "server.start",
      "tool.call",
      "index.build",
      "store.open",
      "store.reload",
      "sync",
      "tool.result",
      "server.stop",
    ]);
  });

  test("CODEGRAPH_LOG_LEVEL=off writes no log", async (t) => {
    const { repo, home, env } = setup(t);
    const server = await spawnServer(t, repo, { ...env, CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LOG_LEVEL: "off" });
    await server.request("tools/call", { name: "find_entity", arguments: { name: "foo" } });
    server.child.stdin.end();
    await server.exit();
    assert.equal(existsSync(join(home, "logs")), false);
  });

  test("diff_vs_base over stdio on a git repo", async (t) => {
    const repo = gitRepo(t, { "src/a.ts": "export function a() { return 1; }\n" });
    repo.git("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo.root, "src/b.ts"), "export function b() { return 2; }\n");
    repo.commit("feature");
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: tempDir(t),
      CODEGRAPH_HOME: tempDir(t),
      CODEGRAPH_INDEXER: "builtin",
      CODEGRAPH_BACKEND: "ladybug",
    };
    const { call } = await connect(t, repo.root, env);
    const r = await call("diff_vs_base");
    assert.notEqual(r.isError, true);
    const out = JSON.parse(bodyOf(r.content[0].text));
    assert.deepEqual(out.files.added.items, ["src/b.ts"]);
    assert.equal(out.base.ref, "main");
    assert.equal(out.head.dirty, false);
    const bad = await call("diff_vs_base", { base: "nope" });
    assert.equal(bad.isError, true);
    assert.equal(bodyOf(bad.content[0].text), "base ref 'nope' does not exist or is not a commit");
  });

  test("two servers and two worktrees with the same folder name never cross answers", async (t) => {
    const repo = gitRepo(t, { "src/a.ts": "export function shared() { return 0; }\n" });
    const worktrees = ["left", "right"].map((branch) => {
      const path = join(tempDir(t), "same-name");
      repo.git("worktree", "add", "-q", "-b", branch, path);
      writeFiles(path, { "src/a.ts": `export function shared() { return ${branch}(); }\nfunction ${branch}() {}\n` });
      return { branch, path };
    });
    const env = { ...setup(t).env, ...envFor(tempDir(t), { CODEGRAPH_BACKEND: "ladybug" }) };
    const servers = [await connect(t, repo.root, env), await connect(t, repo.root, env)];
    const calls = Array.from({ length: 40 }, async (_, i) => {
      const { branch, path } = worktrees[i % 2];
      const args = { path: "src/a.ts", name: "shared", worktree: path };
      const r = await servers[(i >> 1) % 2].call("dependencies", args);
      assert.notEqual(r.isError, true, r.content[0].text);
      const [line, ...rest] = r.content[0].text.split("\n");
      assert.equal(JSON.parse(line.slice("codegraph: ".length)).root, path);
      const out = JSON.parse(rest.join("\n"));
      assert.deepEqual(out.byFile, [{ file: "src/a.ts", entities: [branch], minDistance: 1 }]);
    });
    await Promise.all(calls);
  });

  test("another process's cleanup leaves a worktree's index alone while it is being built", async (t) => {
    const repo = gitRepo(t, { "src/a.ts": "export function main() {}\n" });
    const [w1, w2] = ["w1", "w2"].map((branch) => {
      const path = join(tempDir(t), branch);
      repo.git("worktree", "add", "-q", "-b", branch, path);
      writeFiles(path, { "src/a.ts": `export function only_${branch}() {}\n` });
      return path;
    });
    writeBigRepo(w1); // indexing it takes long enough to be stopped in the middle
    const home = tempDir(t);
    const env = { ...setup(t).env, ...envFor(home, { CODEGRAPH_BACKEND: "ladybug" }) };
    const at = (root: string) => worktreeLocation(home, join(repo.root, ".git"), basename(repo.root), root);
    const a = await connect(t, repo.root, env);
    const b = await connect(t, repo.root, env);
    const names = (r: CallResult) => {
      assert.notEqual(r.isError, true, r.content[0].text);
      return (JSON.parse(bodyOf(r.content[0].text)) as { name: string }[]).map((e) => e.name);
    };
    const list = (worktree?: string) => b.call("list_file_entities", { path: "src/a.ts", worktree });
    assert.deepEqual(names(await list()), ["main"]);
    const rootFiles = () =>
      readdirSync(join(home, "indexes")).map((f) => [f, readFileSync(join(home, "indexes", f), "utf-8")]);
    const before = rootFiles();

    const pending = a.call("find_entity", { name: "f0_0", worktree: w1 });
    const lock = `${at(w1).lockBase}.lock`;
    const deadline = Date.now() + 10_000;
    while (!existsSync(lock) || !existsSync(at(w1).indexDir)) {
      assert.ok(Date.now() < deadline, "timed out waiting for the first index of w1");
      await sleep(1);
    }
    // A stopped process keeps its lock: what follows does not depend on how long indexing takes.
    process.kill(a.pid, "SIGSTOP");
    try {
      assert.ok(existsSync(lock), "w1 was indexed before it could be stopped: make its repo bigger");
      repo.git("worktree", "remove", "--force", w1);
      assert.deepEqual(names(await list(w2)), ["only_w2"]);
      assert.ok(existsSync(lock) && existsSync(at(w1).indexDir), "a held index was removed");
    } finally {
      process.kill(a.pid, "SIGCONT");
    }

    const r = await pending;
    const [line, ...rest] = r.content[0].text.split("\n");
    assert.equal(JSON.parse(line.slice("codegraph: ".length)).root, w1);
    assert.equal(r.isError, true, r.content[0].text);
    assert.equal(rest.join("\n"), "Invalid worktree: it was removed while being examined");

    assert.deepEqual(names(await list(w2)), ["only_w2"]);
    assert.equal(existsSync(at(w1).indexDir), false);
    assert.ok(existsSync(join(at(w2).indexDir, `${at(w2).key}.json`)));
    assert.deepEqual(rootFiles(), before);
  });

  test("usage error exits 1 with usage on stderr and nothing on stdout", async (t) => {
    const { env } = setup(t);
    const r = await runDist([], env);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      "Usage: codegraph-mcp <directory>\n       codegraph-mcp --index-only <directory> [<output.json>]\n       codegraph-mcp --sync <directory>\n",
    );
  });

  test("the removed binary indexer exits 1 before serving", async (t) => {
    const { repo, env } = setup(t);
    const r = await runDist([repo], { ...env, CODEGRAPH_INDEXER: "binary" });
    assert.deepEqual(r, {
      code: 1,
      stdout: "",
      stderr: "The external binary indexer was removed: unset CODEGRAPH_INDEXER\n",
    });
  });

  test("--index-only writes the index and exits 0", async (t) => {
    const { base, repo, env } = setup(t);
    const out = join(base, "out.json");
    const r = await runDist(["--index-only", repo, out], env);
    assert.deepEqual(r, { code: 0, stdout: "", stderr: "" });
    assert.equal(fileMode(out), 0o600);
    assert.equal((readJson(out) as { path: string }).path, repo);
  });

  test("--index-only failure exits 1", async (t) => {
    const { base, repo, env } = setup(t);
    const r = await runDist(["--index-only", repo, join(base, "missing", "out.json")], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^Fatal: ENOENT: /);
  });
});

describe("scripts/index-repo", () => {
  // A fake `npx` next to a symlinked `node` stands in for `npx --package=<tgz>`: it checks
  // the arguments and runs dist/index.js with whatever follows the bin name.
  function fakeNode(t: TestContext, base: string) {
    const bin = join(base, "nodebin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(
      join(bin, "npx"),
      `const a = process.argv.slice(2);
if (a[0] !== "-y" || !a[1].startsWith("--package=") || a[2] !== "codegraph-mcp") { console.error("bad npx args", a); process.exit(9); }
process.argv = [process.argv[0], ${JSON.stringify(DIST)}, ...a.slice(3)];
await import(${JSON.stringify(DIST)});
`,
    );
    return join(bin, "node");
  }

  async function runScript(args: string[], env: Record<string, string>, cwd?: string) {
    try {
      const { stdout, stderr } = await run(INDEX_REPO, args, { env, cwd, timeout: CHILD_TIMEOUT_MS });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const e = error as { code: number; stdout: string; stderr: string };
      return { code: e.code, stdout: e.stdout, stderr: e.stderr };
    }
  }

  test("indexes into CODEGRAPH_HOME where the server looks it up", async (t) => {
    const { base, repo, home, env } = setup(t);
    mkdirSync(home);
    writeFileSync(join(home, "codegraph-mcp.tgz"), "");
    const node = fakeNode(t, base);
    const r = await runScript([repo], { ...env, CODEGRAPH_NODE: node });
    assert.equal(r.code, 0, r.stderr);
    const config = resolveConfig(repo, env, env.HOME);
    assert.equal((readJson(indexPathFor(config)) as { path: string }).path, repo);
  });

  test("relative directory is resolved against the caller's cwd", async (t) => {
    const { base, repo, home, env } = setup(t);
    mkdirSync(home);
    writeFileSync(join(home, "codegraph-mcp.tgz"), "");
    const r = await runScript(["repo"], { ...env, CODEGRAPH_NODE: fakeNode(t, base) }, base);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(indexPathFor(resolveConfig(repo, env, env.HOME))));
  });

  test("usage", async (t) => {
    const { env } = setup(t);
    assert.deepEqual(await runScript([], env), { code: 1, stdout: "", stderr: "Usage: index-repo <directory>\n" });
  });

  test("missing node", async (t) => {
    const { base, env } = setup(t);
    const r = await runScript(["x"], { ...env, CODEGRAPH_NODE: join(base, "no-node") });
    assert.deepEqual(r, {
      code: 1,
      stdout: "",
      stderr: `node not found at ${join(base, "no-node")} (set CODEGRAPH_NODE)\n`,
    });
  });

  test("missing package", async (t) => {
    const { base, home, env } = setup(t);
    const r = await runScript(["x"], { ...env, CODEGRAPH_NODE: fakeNode(t, base) });
    assert.deepEqual(r, {
      code: 1,
      stdout: "",
      stderr: `package not found at ${join(home, "codegraph-mcp.tgz")}\n`,
    });
  });
});
