// On-disk behaviour of the index directory: file names, modes, locks, state and the base-index cache.
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { indexPathFor, repoHash } from "../src/access/index-access.ts";
import { callTool } from "../src/clients/server.ts";
import { GENERATOR } from "../src/engines/indexing/ts-indexer.ts";
import { ensureBaseIndex } from "../src/managers/base-index.ts";
import { runIndexer } from "../src/managers/indexer.ts";
import { defaultSyncDeps, ensureFresh, resetFreshness } from "../src/managers/sync.ts";
import { type Config, resolveConfig } from "../src/utilities/config.ts";
import { fileMode, gitRepo, readJson, tempDir, writeFiles } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

function cfg(root: string, home: string, extra: Record<string, string> = {}): Config {
  const env = { CODEGRAPH_HOME: home, CODEGRAPH_REPO_ID: "files", CODEGRAPH_BACKEND: "none", ...extra };
  return resolveConfig(root, env, os.homedir());
}

function setup(t: T) {
  const repo = gitRepo(t, { "a.ts": "export const a = 1;\n" });
  const home = tempDir(t, "codegraph-home-");
  const config = cfg(repo.root, home);
  const hash = repoHash(config.directory);
  const head = repo.git("rev-parse", "HEAD").trim();
  const inDir = (suffix: string) => join(config.indexDir, `${hash}${suffix}`);
  const baseName = (sha: string) => `${hash}.base-${sha}.${GENERATOR.replaceAll("/", "-")}.json`;
  resetFreshness();
  return { repo, home, config, hash, head, inDir, baseName };
}

const listing = (config: Config): string[] => readdirSync(config.indexDir).sort();

/** A lock held by another live process, released after `ms`; `released()` tells whether that happened. */
function holdLock(path: string, ms: number) {
  let released = false;
  writeFileSync(path, String(process.ppid));
  setTimeout(() => {
    released = true;
    rmSync(path, { force: true });
  }, ms);
  return { released: () => released };
}

describe("index directory files", () => {
  test("a sync leaves exactly the index and state files, 0600, in a new 0700 directory", async (t) => {
    const { config, hash, inDir } = setup(t);
    assert.equal(existsSync(config.indexDir), false);
    await ensureFresh(config);
    assert.equal(fileMode(config.indexDir), 0o700);
    assert.deepEqual(listing(config), [`${hash}.json`, `${hash}.state.json`]);
    for (const suffix of [".json", ".state.json"]) {
      assert.equal(fileMode(inDir(suffix)), 0o600, suffix);
      const text = readFileSync(inDir(suffix), "utf-8");
      assert.equal(text, JSON.stringify(JSON.parse(text)), `${suffix} is compact JSON`);
    }
  });

  test("a base index leaves exactly its cache file, 0600, in a new 0700 directory", async (t) => {
    const { config, head, baseName } = setup(t);
    const { graph } = await ensureBaseIndex(config, head);
    assert.equal(fileMode(config.indexDir), 0o700);
    assert.deepEqual(listing(config), [baseName(head)]);
    const path = join(config.indexDir, baseName(head));
    assert.equal(fileMode(path), 0o600);
    assert.equal(readFileSync(path, "utf-8"), JSON.stringify(graph));
  });

  test("an invalid base sha is rejected before the index directory is created", async (t) => {
    const { config } = setup(t);
    await assert.rejects(ensureBaseIndex(config, "main"), { message: "base sha must be a full hex commit id" });
    assert.equal(existsSync(config.indexDir), false);
  });

  test("the state file holds version 3 and these keys", async (t) => {
    const { config, head, inDir } = setup(t);
    await ensureFresh(config);
    const state = readJson(inDir(".state.json")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(state), ["version", "generator", "repoId", "manifest", "head", "store", "dirty"]);
    assert.equal(state.version, 3);
    assert.equal(state.dirty, false); // the committed a.ts, unchanged
    assert.equal(state.generator, GENERATOR);
    assert.equal(state.repoId, "files");
    assert.equal(state.head, head);
    assert.equal(state.store, null);
    assert.deepEqual(Object.keys(state.manifest as object), ["a.ts"]);
  });

  test("a corrupt state file means no previous index", async (t) => {
    const { config, inDir } = setup(t);
    await ensureFresh(config);
    for (const content of ["not json{", "null"]) {
      writeFileSync(inDir(".state.json"), content);
      resetFreshness();
      assert.equal((await ensureFresh(config)).reason, "no previous index", content);
    }
  });

  test("a failing store load leaves the new index and no state or lock", async (t) => {
    const { repo, home, hash } = setup(t);
    const config = cfg(repo.root, home, { CODEGRAPH_BACKEND: "ladybug" });
    const store = () => Promise.reject(new Error("store down"));
    await assert.rejects(ensureFresh(config, {}, { ...defaultSyncDeps, store }), { message: "store down" });
    assert.deepEqual(listing(config), [`${hash}.json`]);
  });
});

describe("index directory locks", () => {
  test("a held <hash>.base.lock makes a base index wait", async (t) => {
    const { config, head, inDir, baseName } = setup(t);
    await ensureFresh(config);
    const lock = holdLock(inDir(".base.lock"), 300);
    await ensureBaseIndex(config, head);
    assert.equal(lock.released(), true);
    assert.ok(listing(config).includes(baseName(head)));
    assert.equal(existsSync(inDir(".base.lock")), false);
  });

  test("a held <hash>.lock makes a sync wait", async (t) => {
    const { config, head, inDir } = setup(t);
    await ensureBaseIndex(config, head);
    const lock = holdLock(inDir(".lock"), 300);
    await ensureFresh(config);
    assert.equal(lock.released(), true);
    assert.equal(existsSync(inDir(".lock")), false);
  });

  test("a held <hash>.lock makes the index tool without a store and --index-only wait", async (t) => {
    const { config, hash, inDir } = setup(t);
    await ensureFresh(config);
    for (const run of [() => callTool(config, "index", {}), () => runIndexer(config, indexPathFor(config))]) {
      const lock = holdLock(inDir(".lock"), 300);
      await run();
      assert.equal(lock.released(), true);
      assert.deepEqual(listing(config), [`${hash}.json`, `${hash}.state.json`]);
    }
  });

  test("--index-only with another output does not wait for the lock", { timeout: 10_000 }, async (t) => {
    const { config, home, inDir } = setup(t);
    await ensureFresh(config);
    writeFileSync(inDir(".lock"), String(process.ppid));
    await runIndexer(config, join(home, "elsewhere.json"));
    assert.equal(existsSync(inDir(".lock")), true);
  });

  test("a repo that disappears after a sync keeps its index and state, and works again once back", async (t) => {
    const { repo, config, inDir } = setup(t);
    await ensureFresh(config);
    const read = () => [".json", ".state.json"].map((s) => readFileSync(inDir(s), "utf-8"));
    const before = read();
    const files = listing(config);
    renameSync(repo.root, `${repo.root}.away`);
    t.after(() => rmSync(`${repo.root}.away`, { recursive: true, force: true }));
    resetFreshness();
    await assert.rejects(ensureFresh(config), { message: `Not a directory: ${repo.root}` });
    assert.deepEqual(read(), before);
    assert.deepEqual(listing(config), files);
    renameSync(`${repo.root}.away`, repo.root);
    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "fresh");
  });

  test("the sync lock and the base lock are independent", async (t) => {
    const { config, head, inDir } = setup(t);
    await ensureBaseIndex(config, head);
    writeFileSync(inDir(".lock"), String(process.ppid));
    rmSync(join(config.indexDir, listing(config).find((n) => n.includes(".base-")) as string));
    assert.equal((await ensureBaseIndex(config, head)).cached, false);
    assert.equal(existsSync(inDir(".lock")), true);
    rmSync(inDir(".lock"));

    writeFileSync(inDir(".base.lock"), String(process.ppid));
    assert.equal((await ensureFresh(config)).status, "reindexed");
    assert.equal(existsSync(inDir(".base.lock")), true);
  });
});

describe("base index cache", () => {
  test("a hit refreshes the mtime without rewriting the file", async (t) => {
    const { config, head, baseName } = setup(t);
    await ensureBaseIndex(config, head);
    const path = join(config.indexDir, baseName(head));
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(path, old, old);
    const before = statSync(path);
    assert.equal((await ensureBaseIndex(config, head)).cached, true);
    const after = statSync(path);
    assert.equal(after.ino, before.ino);
    assert.ok(after.mtimeMs > before.mtimeMs);
    assert.deepEqual(listing(config), [baseName(head)]);
  });

  test("only the 3 most recently used stay; other files are untouched", async (t) => {
    const { repo, config, head, hash, inDir, baseName } = setup(t);
    const shas = [head];
    for (let i = 2; i <= 4; i++) {
      writeFiles(repo.root, { "a.ts": `export const a = ${i};\n` });
      shas.push(repo.commit(`c${i}`));
    }
    await ensureFresh(config);
    const otherRepo = `${"0".repeat(32)}.base-${head}.x.json`;
    writeFiles(config.indexDir, { [otherRepo]: "{}" });
    utimesSync(join(config.indexDir, otherRepo), new Date(0), new Date(0));
    const age = (sha: string, minutes: number) => {
      const when = new Date(Date.now() - minutes * 60_000);
      utimesSync(join(config.indexDir, baseName(sha)), when, when);
    };
    for (const [i, sha] of shas.slice(0, 3).entries()) {
      await ensureBaseIndex(config, sha);
      age(sha, 30 - i);
    }
    await ensureBaseIndex(config, shas[0]); // a hit: the oldest build is now the most recently used
    await ensureBaseIndex(config, shas[3]);
    const expected = [
      otherRepo,
      `${hash}.json`,
      `${hash}.state.json`,
      ...[shas[0], shas[2], shas[3]].map(baseName),
    ].sort();
    assert.deepEqual(listing(config), expected);
    assert.equal(existsSync(inDir(`.base-${shas[1]}.${GENERATOR.replaceAll("/", "-")}.json`)), false);
  });
});
