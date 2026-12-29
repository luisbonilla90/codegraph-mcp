import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { indexPathFor } from "../src/access/index-access.ts";
import { summarize } from "../src/clients/index-summary.ts";
import { runIndexer } from "../src/managers/indexer.ts";
import { resolveConfig } from "../src/utilities/config.ts";
import { writeFileAtomic } from "../src/utilities/fsutil.ts";
import { configFor, fileMode, listTree, readJson, tempDir, writeFiles, writeSampleRepo } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];

// biome-ignore lint/suspicious/noExplicitAny: graph JSON
type AnyGraph = any;

function setup(t: TestContext) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const config = configFor(repo, home);
  return { base, repo, home, config, output: indexPathFor(config) };
}

const fileNames = (path: string): string[] =>
  (readJson(path) as AnyGraph).nodes
    .filter((n: AnyGraph) => n.type === "File")
    .map((n: AnyGraph) => n.name)
    .sort();

const SAMPLE_INDEXED = ["src/app.py", "src/util.js"];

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
  test("writes the graph of the repo's sources, privately, without touching the repo", async (t) => {
    const { repo, config, output } = setup(t);
    const before = listTree(repo);
    await runIndexer(config, output);
    const graph = readJson(output) as AnyGraph;
    assert.equal(graph.path, repo);
    const files = graph.nodes.filter((n: AnyGraph) => n.type === "File");
    assert.deepEqual(
      files.map((n: AnyGraph) => [n.name, n.path]).sort(),
      SAMPLE_INDEXED.map((name) => [name, join(repo, name)]),
    );
    assert.equal(fileMode(output), 0o600);
    assert.equal(fileMode(config.indexDir), 0o700);
    assert.deepEqual(readdirSync(config.indexDir), [basename(output)]);
    assert.deepEqual(listTree(repo), before);
  });

  test("output may live outside the index dir", async (t) => {
    const { base, config } = setup(t);
    const output = join(base, "elsewhere.json");
    await runIndexer(config, output);
    assert.deepEqual(fileNames(output), SAMPLE_INDEXED);
    assert.equal(fileMode(output), 0o600);
    assert.deepEqual(readdirSync(config.indexDir), []);
  });

  test("re-indexing replaces the previous index", async (t) => {
    const { repo, config, output } = setup(t);
    await runIndexer(config, output);
    writeFiles(repo, { "src/new.py": "def fresh(): pass\n" });
    await runIndexer(config, output);
    assert.ok(fileNames(output).includes("src/new.py"));
  });

  test("missing repository directory: rejects before creating anything", async (t) => {
    const { base, config, output } = setup(t);
    const missing = { ...config, directory: join(base, "nope") };
    await assert.rejects(runIndexer(missing, output), { message: `Not a directory: ${join(base, "nope")}` });
    assert.ok(!existsSync(config.indexDir));
  });

  test("repository path that is a file", async (t) => {
    const { repo, config, output } = setup(t);
    const file = { ...config, directory: join(repo, "README.md") };
    await assert.rejects(runIndexer(file, output), { message: `Not a directory: ${join(repo, "README.md")}` });
  });

  /** Indexes once, then makes the output's directory read-only: the next run fails and changes nothing there. */
  async function assertKeptInReadOnlyDir({ repo, config }: ReturnType<typeof setup>, output: string) {
    await runIndexer(config, output);
    const previous = readFileSync(output, "utf-8");
    writeFiles(repo, { "src/new.py": "def fresh(): pass\n" });
    chmodSync(dirname(output), 0o500);
    try {
      await assert.rejects(runIndexer(config, output), { code: "EACCES" });
    } finally {
      chmodSync(dirname(output), 0o700);
    }
    assert.equal(readFileSync(output, "utf-8"), previous);
    assert.deepEqual(readdirSync(dirname(output)), [basename(output)]);
  }

  test(
    "a failed write rejects, keeps the previous index and leaves nothing behind",
    { skip: process.getuid?.() === 0 },
    async (t) => {
      const env = setup(t);
      const dir = join(env.base, "out");
      mkdirSync(dir);
      await assertKeptInReadOnlyDir(env, join(dir, "index.json"));
    },
  );

  test(
    "index dir not writable: rejects with EACCES, previous index kept, nothing left behind",
    { skip: process.getuid?.() === 0 },
    async (t) => {
      const env = setup(t);
      await assertKeptInReadOnlyDir(env, env.output);
    },
  );

  test("concurrent runs on the same repo and output all succeed", async (t) => {
    const { config, output } = setup(t);
    await Promise.all(Array.from({ length: 6 }, () => runIndexer(config, output)));
    assert.deepEqual(fileNames(output), SAMPLE_INDEXED);
    assert.deepEqual(readdirSync(config.indexDir), [basename(output)]);
  });

  test("concurrent runs on different repos sharing CODEGRAPH_HOME stay separate", async (t) => {
    const base = tempDir(t);
    const home = join(base, "home");
    const repos = Array.from({ length: 4 }, (_, i) => {
      const repo = join(base, `repo${i}`);
      writeFiles(repo, { [`only_in_${i}.py`]: `def f${i}(): pass\n` });
      return configFor(repo, home);
    });
    await Promise.all(repos.map((c) => runIndexer(c, indexPathFor(c))));
    repos.forEach((c, i) => {
      assert.deepEqual(fileNames(indexPathFor(c)), [`only_in_${i}.py`]);
      assert.equal((readJson(indexPathFor(c)) as AnyGraph).path, c.directory);
    });
    assert.deepEqual(readdirSync(repos[0].indexDir).sort(), repos.map((c) => basename(indexPathFor(c))).sort());
  });
});

describe("runIndexer output", () => {
  test("indexes in-process, writes 0600 JSON and summarizes; syntax errors go to stderr", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, { "a.ts": "export function a() { return b(); }\nfunction b() {}\n", "bad.ts": "function (\n" });
    const config = resolveConfig(repo, { CODEGRAPH_HOME: join(base, "home") }, os.homedir());
    const output = join(base, "out.json");
    const r = summarize(await runIndexer(config, output));
    assert.match(
      r.stdout,
      /^files=2 entities=2 Call=1 Reference=0 Inheritance=0 Implementation=0 Override=0 Import=0 /,
    );
    assert.match(r.stderr, /^syntax error in bad\.ts: /);
    assert.equal(fileMode(output), 0o600);
    const g = readJson(output) as { generator: string; nodes: unknown[] };
    assert.equal(g.generator, "codegraph-builtin/10");
  });

  test("clean repo: empty stderr", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, { "a.ts": "export const a = 1;\n" });
    const config = resolveConfig(repo, { CODEGRAPH_HOME: join(base, "home") }, os.homedir());
    assert.equal(summarize(await runIndexer(config, join(base, "o.json"))).stderr, "");
  });
});
