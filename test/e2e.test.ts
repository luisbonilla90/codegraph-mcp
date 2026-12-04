// End-to-end tests against the built artifact (dist/index.js) as a real child process
// speaking MCP over stdio — the way MCP clients run it. They exercise no internals, so
// they keep passing across any internal restructuring (workers, processes, caching).
// `npm test` builds first.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { indexPathFor, resolveConfig } from "../src/config.ts";
import { ROOT, envFor, fileMode, gitRepo, installFakeBinary, readJson, tempDir, writeSampleRepo } from "./helpers.ts";

const run = promisify(execFile);
// A process that hangs (e.g. starts serving when it should have refused) fails fast instead of blocking the suite.
const CHILD_TIMEOUT_MS = 20_000;
const DIST = join(ROOT, "dist", "index.js");
const INDEX_REPO = join(ROOT, "scripts", "index-repo");

type TestContext = Parameters<typeof tempDir>[0];
type CallResult = { content: { type: string; text: string }[]; isError?: boolean };

function setup(t: TestContext) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const fake = installFakeBinary(home);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, ...envFor(home, fake) };
  return { base, repo, home, fake, env };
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

test("dist is built", () => {
  assert.ok(existsSync(DIST), "run `npm run build` (npm test does it)");
});

describe("stdio server (dist/index.js)", () => {
  test("full session: list tools, index, query, errors", async (t) => {
    const { repo, env } = setup(t);
    const transport = new StdioClientTransport({ command: process.execPath, args: [DIST, repo], env, stderr: "pipe" });
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(transport); // stderr stream exists once the process is spawned
    const stderr: string[] = [];
    transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
    t.after(() => client.close());

    assert.deepEqual(client.getServerVersion(), { name: "mcp-server-codegraph", version: "0.4.0-hardened" });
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

    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as CallResult;

    assert.deepEqual(await call("list_file_entities", { path: "src/app.py" }), {
      content: [{ type: "text", text: "Error: Index not found. Run the `index` tool first." }],
      isError: true,
    });
    const config = resolveConfig(repo, env, process.platform, env.HOME);
    assert.deepEqual(await call("index"), {
      content: [
        {
          type: "text",
          text: `Indexed.\nstdout: fake-graph: indexing ${repo} -> ${indexPathFor(config)}\n\nstderr: fake-graph: warning\n`,
        },
      ],
    });
    const entities = JSON.parse((await call("list_file_entities", { path: "src/util.js" })).content[0].text);
    assert.deepEqual(entities, [
      { name: "foo", type: "Function", start: 0, end: 0 },
      { name: "bar", type: "Function", start: 1, end: 1 },
      { name: "Shape", type: "Class", start: 2, end: 2 },
      { name: "Circle", type: "Class", start: 3, end: 3 },
    ]);
    const rels = JSON.parse(
      (await call("list_entity_relationships", { path: "src/util.js", name: "Circle" })).content[0].text,
    );
    assert.deepEqual(rels, [
      {
        type: "Inheritance",
        source: { name: "Circle", type: "Class", start: 3, end: 3, file: "src/util.js" },
        target: { name: "Shape", type: "Class", start: 2, end: 2, file: "src/util.js" },
        data: { inheritance: "Shape" },
      },
    ]);
    assert.deepEqual(await call("list_file_entities", { path: ".hidden/secret.py" }), {
      content: [{ type: "text", text: "File not found: .hidden/secret.py" }],
      isError: true,
    });

    // Index lives outside the repo, private, named by hash.
    assert.equal(fileMode(indexPathFor(config)), 0o600);
    assert.ok(!existsSync(join(repo, "index.json")));
    assert.match(stderr.join(""), /MCP Server CodeGraph \(hardened\) on stdio\. sandbox=(on|off)/);
  });

  test("concurrent requests over one stdio connection", async (t) => {
    const { repo, env } = setup(t);
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [DIST, repo], env, stderr: "pipe" }),
    );
    t.after(() => client.close());
    await client.callTool({ name: "index", arguments: {} });
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        client.callTool({ name: "list_file_entities", arguments: { path: "src/app.py" } }),
      ),
    );
    for (const r of results) assert.deepEqual(r, results[0]);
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
    const transport = new StdioClientTransport({ command: process.execPath, args: [DIST, repo.root], env });
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(transport);
    t.after(() => client.close());
    const r = (await client.callTool({ name: "diff_vs_base", arguments: {} })) as CallResult;
    assert.notEqual(r.isError, true);
    const out = JSON.parse(r.content[0].text);
    assert.deepEqual(out.files.added.items, ["src/b.ts"]);
    assert.equal(out.base.ref, "main");
    assert.equal(out.head.dirty, false);
    const bad = (await client.callTool({ name: "diff_vs_base", arguments: { base: "nope" } })) as CallResult;
    assert.deepEqual(bad, {
      content: [{ type: "text", text: "base ref 'nope' does not exist or is not a commit" }],
      isError: true,
    });
  });

  test("usage error exits 1 with usage on stderr and nothing on stdout", async (t) => {
    const { env } = setup(t);
    const r = await runDist([], env);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      "Usage: mcp-server-codegraph <directory>\n       mcp-server-codegraph --index-only <directory> [<output.json>]\n       mcp-server-codegraph --sync <directory>\n",
    );
  });

  test("bad binary exits 1 before serving", async (t) => {
    const { repo, env } = setup(t);
    const r = await runDist([repo], { ...env, CODEGRAPH_BINARY_SHA256: "0".repeat(64) });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^Fatal: graph binary SHA-256 mismatch\./);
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
    const { base, repo, env, fake } = setup(t);
    fake.setBehavior({ mode: "garbage" });
    const r = await runDist(["--index-only", repo, join(base, "out.json")], env);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "Fatal: indexer produced invalid JSON\n");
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
if (a[0] !== "-y" || !a[1].startsWith("--package=") || a[2] !== "mcp-server-codegraph") { console.error("bad npx args", a); process.exit(9); }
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
    writeFileSync(join(home, "mcp-server-codegraph-hardened.tgz"), "");
    const node = fakeNode(t, base);
    const r = await runScript([repo], { ...env, CODEGRAPH_NODE: node });
    assert.equal(r.code, 0, r.stderr);
    const config = resolveConfig(repo, env, process.platform, env.HOME);
    assert.equal((readJson(indexPathFor(config)) as { path: string }).path, repo);
  });

  test("relative directory is resolved against the caller's cwd", async (t) => {
    const { base, repo, home, env } = setup(t);
    writeFileSync(join(home, "mcp-server-codegraph-hardened.tgz"), "");
    const r = await runScript(["repo"], { ...env, CODEGRAPH_NODE: fakeNode(t, base) }, base);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(indexPathFor(resolveConfig(repo, env, process.platform, env.HOME))));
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
      stderr: `package not found at ${join(home, "mcp-server-codegraph-hardened.tgz")}\n`,
    });
  });
});
