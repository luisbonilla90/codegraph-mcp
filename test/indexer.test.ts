import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { indexPathFor, resolveConfig } from "../src/config.ts";
import { writeFileAtomic } from "../src/fsutil.ts";
import { relocateIndexPaths, runIndexer } from "../src/indexer.ts";
import {
  type Behavior,
  IS_DARWIN,
  configFor,
  fileMode,
  installFakeBinary,
  readJson,
  tempDir,
  writeFiles,
  writeSampleRepo,
} from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];

// biome-ignore lint/suspicious/noExplicitAny: graph JSON
type AnyGraph = any;

function setup(t: TestContext, behavior: Behavior = {}, env: Record<string, string> = {}) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const fake = installFakeBinary(home, behavior);
  const config = configFor(repo, home, fake, env);
  return { base, repo, home, fake, config, output: indexPathFor(config) };
}

/** Index dir holds nothing but final index files; views dir holds nothing. */
function assertNoLeftovers(config: { indexDir: string; viewsDir: string }, keep: string[] = []) {
  if (existsSync(config.indexDir)) {
    assert.deepEqual(readdirSync(config.indexDir).sort(), [...keep].sort(), "index dir has temp leftovers");
  }
  if (existsSync(config.viewsDir)) assert.deepEqual(readdirSync(config.viewsDir), [], "views dir has leftovers");
}

const EXPECTED_SEEN = [".env", "README.md", "lib.rs", "src/app.py", "src/util.js"];

describe("relocateIndexPaths", () => {
  test("maps view paths back to the repo and leaves everything else alone", () => {
    const graph = {
      path: "/views/abc",
      nodes: [
        { name: "", path: "/views/abc" },
        { name: "a", path: "/views/abc/src/a.py" },
        { name: "sibling", path: "/views/abcdef/x.py" },
        { name: "other", path: "/elsewhere/x.py" },
        { name: "nopath" },
        { name: "numeric", path: 42 },
        null,
      ],
      links: [{ source_id: "1", target_id: "2", data: { path: "/views/abc/untouched" } }],
    };
    const result = relocateIndexPaths(graph, "/views/abc", "/repo");
    assert.equal(result, graph, "mutates in place and returns the same object");
    assert.deepEqual(graph, {
      path: "/repo",
      nodes: [
        { name: "", path: "/repo" },
        { name: "a", path: "/repo/src/a.py" },
        { name: "sibling", path: "/views/abcdef/x.py" },
        { name: "other", path: "/elsewhere/x.py" },
        { name: "nopath" },
        { name: "numeric", path: 42 },
        null,
      ],
      links: [{ source_id: "1", target_id: "2", data: { path: "/views/abc/untouched" } }],
    });
  });

  test("view root given with a trailing slash", () => {
    const graph = { nodes: [{ path: "/v/x/a.py" }], links: [] };
    relocateIndexPaths(graph, "/v/x/", "/repo");
    assert.equal(graph.nodes[0].path, "/repo/a.py");
  });

  test("tolerates graphs without path or nodes", () => {
    assert.deepEqual(relocateIndexPaths({ links: [] }, "/v", "/r"), { links: [] });
    assert.deepEqual(relocateIndexPaths({ path: 1, nodes: "x" }, "/v", "/r"), { path: 1, nodes: "x" });
  });
});

describe("writeFileAtomic", () => {
  test("creates the file with mode 0600 and no temp leftovers", (t) => {
    const dir = tempDir(t);
    const target = join(dir, "out.json");
    writeFileAtomic(target, "one");
    assert.equal(readFileSync(target, "utf-8"), "one");
    assert.equal(fileMode(target), 0o600);
    assert.deepEqual(readdirSync(dir), ["out.json"]);
  });

  test("replaces an existing file (also fixing its mode)", (t) => {
    const dir = tempDir(t);
    const target = join(dir, "out.json");
    writeFileSync(target, "old", { mode: 0o644 });
    writeFileAtomic(target, "new");
    assert.equal(readFileSync(target, "utf-8"), "new");
    assert.equal(fileMode(target), 0o600);
    assert.deepEqual(readdirSync(dir), ["out.json"]);
  });

  test("fails cleanly when the directory does not exist", (t) => {
    assert.throws(() => writeFileAtomic(join(tempDir(t), "missing", "out.json"), "x"), { code: "ENOENT" });
  });

  test("cleans its temp file when the rename fails", (t) => {
    const dir = tempDir(t);
    const target = join(dir, "target");
    mkdirSync(join(target, "occupied"), { recursive: true }); // rename onto a non-empty dir fails
    assert.throws(() => writeFileAtomic(target, "x"));
    assert.deepEqual(readdirSync(dir), ["target"]);
  });
});

describe("runIndexer", () => {
  test(`writes the relocated graph (sandbox ${IS_DARWIN ? "on" : "off"})`, async (t) => {
    const { repo, config, output } = setup(t);
    const result = await runIndexer(config, output);
    assert.deepEqual(
      result,
      {
        stdout: `fake-graph: indexing ${repo} -> ${output}\n`,
        stderr: "fake-graph: warning\n",
      },
      "binary-reported view/temp paths are rewritten to the repo and the final output",
    );

    const raw = readFileSync(output, "utf-8");
    const graph = JSON.parse(raw) as AnyGraph;
    assert.equal(graph.path, repo);
    assert.deepEqual(graph.seen, EXPECTED_SEEN, "binary only sees the filtered view");
    assert.ok(!raw.includes("/views/"), "no view path leaks into the index");
    const files = graph.nodes.filter((n: AnyGraph) => n.type === "File");
    assert.deepEqual(files.map((n: AnyGraph) => [n.name, n.path]).sort(), [
      ["lib.rs", join(repo, "lib.rs")],
      ["src/app.py", join(repo, "src/app.py")],
      ["src/util.js", join(repo, "src/util.js")],
    ]);
    assert.equal(fileMode(output), 0o600);
    assert.equal(fileMode(config.indexDir), 0o700);
    assertNoLeftovers(config, [output.split("/").pop() as string]);
  });

  test("output may live outside the index dir, even with the sandbox on", async (t) => {
    const { base, config } = setup(t);
    const output = join(base, "elsewhere.json");
    await runIndexer(config, output);
    assert.deepEqual((readJson(output) as AnyGraph).seen, EXPECTED_SEEN);
    assert.equal(fileMode(output), 0o600);
    assertNoLeftovers(config);
  });

  test("re-indexing replaces the previous index", async (t) => {
    const { repo, config, output } = setup(t);
    await runIndexer(config, output);
    writeFiles(repo, { "src/new.py": "def fresh(): pass\n" });
    await runIndexer(config, output);
    assert.ok((readJson(output) as AnyGraph).seen.includes("src/new.py"));
  });

  test("binary is verified before anything is created", async (t) => {
    const { config, output, fake } = setup(t);
    writeFileSync(fake.binaryPath, "#!/bin/sh\necho tampered\n", { mode: 0o755 });
    await assert.rejects(runIndexer(config, output), /SHA-256 mismatch/);
    assert.ok(!existsSync(config.indexDir));
    assert.ok(!existsSync(config.viewsDir));
  });

  test("missing repository directory", async (t) => {
    const { base, config, output } = setup(t);
    const missing = { ...config, directory: join(base, "nope") };
    await assert.rejects(runIndexer(missing, output), { message: `Not a directory: ${join(base, "nope")}` });
  });

  test("repository path that is a file", async (t) => {
    const { repo, config, output } = setup(t);
    const file = { ...config, directory: join(repo, "lib.rs") };
    await assert.rejects(runIndexer(file, output), { message: `Not a directory: ${join(repo, "lib.rs")}` });
  });

  const failures: [string, Behavior, RegExp][] = [
    ["non-zero exit", { mode: "fail" }, /^indexer failed: Command failed: .*\nstderr: fake-graph: warning\nboom\n$/s],
    ["invalid JSON", { mode: "garbage" }, /^indexer produced invalid JSON$/],
    ["wrong shape", { mode: "badshape" }, /^indexer produced a malformed graph \(expected nodes\[\] and links\[\]\)$/],
    ["no output file", { mode: "nooutput" }, /^indexer produced no output$/],
  ];
  for (const [label, behavior, message] of failures) {
    test(`${label}: rejects, keeps the previous index, leaves nothing behind`, async (t) => {
      const { config, output, fake } = setup(t);
      await runIndexer(config, output);
      const previous = readFileSync(output, "utf-8");
      fake.setBehavior(behavior);
      await assert.rejects(runIndexer(config, output), { message });
      assert.equal(readFileSync(output, "utf-8"), previous);
      assertNoLeftovers(config, [output.split("/").pop() as string]);
    });
  }

  test("timeout kills the binary and reports it", async (t) => {
    const { config, output } = setup(t, { delayMs: 10_000 }, { CODEGRAPH_INDEX_TIMEOUT_MS: "300" });
    const started = Date.now();
    await assert.rejects(runIndexer(config, output), {
      message: "indexer failed: timed out after 300ms (SIGTERM)\nstderr: fake-graph: warning\n",
    });
    assert.ok(Date.now() - started < 5000);
    assert.ok(!existsSync(output));
    assertNoLeftovers(config);
  });

  test("concurrent runs on the same repo and output all succeed", async (t) => {
    const { config, output } = setup(t, { delayMs: 50 });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => runIndexer(config, output)));
    assert.deepEqual(
      results.map((r) => r.status),
      Array(6).fill("fulfilled"),
    );
    assert.deepEqual((readJson(output) as AnyGraph).seen, EXPECTED_SEEN);
    assertNoLeftovers(config, [output.split("/").pop() as string]);
  });

  test("concurrent runs on different repos sharing CODEGRAPH_HOME stay separate", async (t) => {
    const base = tempDir(t);
    const home = join(base, "home");
    const fake = installFakeBinary(home, { delayMs: 30 });
    const repos = Array.from({ length: 4 }, (_, i) => {
      const repo = join(base, `repo${i}`);
      writeFiles(repo, { [`only_in_${i}.py`]: `def f${i}(): pass\n` });
      return configFor(repo, home, fake);
    });
    await Promise.all(repos.map((c) => runIndexer(c, indexPathFor(c))));
    repos.forEach((c, i) => {
      const graph = readJson(indexPathFor(c)) as AnyGraph;
      assert.deepEqual(graph.seen, [`only_in_${i}.py`]);
      assert.equal(graph.path, c.directory);
    });
    assertNoLeftovers(
      repos[0],
      repos.map((c) => indexPathFor(c).split("/").pop() as string),
    );
  });
});

describe("binary isolation", () => {
  async function probe(t: TestContext, sandbox: boolean) {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    t.after(() => server.close());
    const port = (server.address() as net.AddressInfo).port;
    const base = tempDir(t);
    const writePath = join(base, "escaped.txt");
    const { config, output } = setup(t, { probe: { writePath, port } }, sandbox ? {} : { CODEGRAPH_SANDBOX: "0" });
    await runIndexer(config, output);
    return { probe: (readJson(output) as AnyGraph).probe, writePath, config };
  }

  test("binary gets only PATH, HOME=<CODEGRAPH_HOME>, LANG and runs in the index dir", async (t) => {
    const { probe: p, config } = await probe(t, IS_DARWIN);
    // macOS itself adds __CF_USER_TEXT_ENCODING (uid + text encoding, not a secret) to every process.
    const osInjected = new Set(["__CF_USER_TEXT_ENCODING"]);
    assert.deepEqual(
      p.envKeys.filter((k: string) => !osInjected.has(k)),
      ["HOME", "LANG", "PATH"],
    );
    assert.equal(p.home, config.homeDir);
    assert.equal(realpathSync(p.cwd), realpathSync(config.indexDir));
  });

  test("sandbox denies network and writes outside the index dir", { skip: !IS_DARWIN && "macOS only" }, async (t) => {
    const { probe: p, writePath } = await probe(t, true);
    assert.equal(p.write, "EPERM");
    assert.equal(p.network, "EPERM");
    assert.ok(!existsSync(writePath));
  });

  test("control: without the sandbox the same probe succeeds", async (t) => {
    const { probe: p, writePath } = await probe(t, false);
    assert.equal(p.write, "ok");
    assert.equal(p.network, "ok");
    assert.ok(existsSync(writePath));
  });
});

describe("runIndexer (builtin)", () => {
  test("indexes in-process, writes 0600 JSON and summarizes; syntax errors go to stderr", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, { "a.ts": "export function a() { return b(); }\nfunction b() {}\n", "bad.ts": "function (\n" });
    const config = resolveConfig(repo, { CODEGRAPH_HOME: join(base, "home") }, process.platform, os.homedir());
    const output = join(base, "out.json");
    const r = await runIndexer(config, output);
    assert.match(
      r.stdout,
      /^files=2 entities=2 Call=1 Reference=0 Inheritance=0 Implementation=0 Override=0 Import=0 /,
    );
    assert.match(r.stderr, /^syntax error in bad\.ts: /);
    assert.equal(fileMode(output), 0o600);
    const g = readJson(output) as { generator: string; nodes: unknown[] };
    assert.equal(g.generator, "codegraph-builtin/3");
  });

  test("clean repo: empty stderr", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, { "a.ts": "export const a = 1;\n" });
    const config = resolveConfig(repo, { CODEGRAPH_HOME: join(base, "home") }, process.platform, os.homedir());
    assert.equal((await runIndexer(config, join(base, "o.json"))).stderr, "");
  });
});
