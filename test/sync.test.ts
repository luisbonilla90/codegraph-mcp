// Sync lock: serialization, stale locks, timeouts.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { closeStores } from "../src/access/graph-store/stores.ts";
import { indexPathFor, statePathFor } from "../src/access/index-access.ts";
import { GENERATOR } from "../src/engines/indexing/ts-indexer.ts";
import { ensureFresh, resetFreshness } from "../src/managers/sync.ts";
import { resolveConfig } from "../src/utilities/config.ts";
import { configFor, gitRepo, gitShim, readJson, tempDir, writeFiles } from "./helpers.ts";

describe("ensureFresh git usage", () => {
  test("a fresh check only reads HEAD; history (git log) is read when re-indexing into a store", async (t) => {
    const repo = gitRepo(t, { "a.ts": "export const a = 1;\n" });
    const config = resolveConfig(
      repo.root,
      {
        CODEGRAPH_HOME: tempDir(t),
        CODEGRAPH_REPO_ID: "s2",
        CODEGRAPH_BACKEND: "ladybug",
        CODEGRAPH_INDEXER: "builtin",
      },
      os.homedir(),
    );
    t.after(() => closeStores());
    const shim = gitShim(t);
    const logs = () => shim.calls().filter((c) => c.includes("log"));

    assert.equal((await ensureFresh(config)).status, "reindexed");
    assert.equal(logs().length, 1, "re-index reads history");
    const before = shim.calls().length;

    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "fresh");
    assert.equal(logs().length, 1, "the fresh path runs no git log");
    assert.ok(shim.calls().length > before, "HEAD is still checked");

    resetFreshness();
    assert.equal((await ensureFresh(config, { force: true })).reason, "forced");
    assert.equal(logs().length, 1, "same HEAD and day: history is not read again");

    writeFiles(repo.root, { "a.ts": "export const a = 2;\n" });
    repo.commit("two");
    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "reindexed");
    assert.equal(logs().length, 2, "a new commit reads it again");
  });
});

describe("ensureFresh recheck", () => {
  test("recheck skips the recent-check shortcut but re-indexes only when something changed", async (t) => {
    const repo = gitRepo(t, { "a.ts": "export const a = 1;\n" });
    const config = resolveConfig(
      repo.root,
      { CODEGRAPH_HOME: tempDir(t), CODEGRAPH_REPO_ID: "s3", CODEGRAPH_BACKEND: "none", CODEGRAPH_INDEXER: "builtin" },
      os.homedir(),
    );
    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "reindexed");
    assert.equal((await ensureFresh(config)).reason, "checked recently");
    assert.equal((await ensureFresh(config, { recheck: true })).status, "fresh");
    writeFiles(repo.root, { "b.ts": "export const b = 1;\n" });
    assert.equal((await ensureFresh(config)).reason, "checked recently");
    const r = await ensureFresh(config, { recheck: true });
    assert.deepEqual([r.status, r.reason], ["reindexed", "files changed"]);
  });
});

describe("ensureFresh with python", () => {
  test("a .py repo indexes, and editing a .py reindexes with reason files changed", async (t) => {
    const repo = gitRepo(t, { "a.py": "def a(): pass\n" });
    const config = resolveConfig(
      repo.root,
      { CODEGRAPH_HOME: tempDir(t), CODEGRAPH_REPO_ID: "py1", CODEGRAPH_BACKEND: "none", CODEGRAPH_INDEXER: "builtin" },
      os.homedir(),
    );
    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "reindexed");
    assert.equal((await ensureFresh(config, { recheck: true })).status, "fresh");
    writeFiles(repo.root, { "a.py": "def a(): pass\n\n\ndef b(): pass\n" });
    const r = await ensureFresh(config, { recheck: true });
    assert.deepEqual([r.status, r.reason], ["reindexed", "files changed"]);
  });
});

describe("ensureFresh after the removed binary indexer", () => {
  // The binary's graph had no generator; its state file recorded the generator "external-binary".
  const binaryIndex = JSON.stringify({ nodes: [{ id: "file-1", type: "File", name: "stale.rs" }], links: [] });

  for (const [left, reason] of [
    ["index and state", "indexer changed"],
    ["index only", "no previous index"],
  ]) {
    test(`a leftover ${left} is rebuilt, not served`, async (t) => {
      const repo = tempDir(t);
      writeFiles(repo, { "a.ts": "export const a = 1;\n" });
      const config = configFor(repo, tempDir(t), { CODEGRAPH_REPO_ID: "left" });
      await ensureFresh(config, { force: true });
      const state = readJson(statePathFor(config)) as Record<string, unknown>;
      writeFileSync(indexPathFor(config), binaryIndex);
      if (left === "index only") rmSync(statePathFor(config));
      else writeFileSync(statePathFor(config), JSON.stringify({ ...state, generator: "external-binary" }));

      resetFreshness();
      const r = await ensureFresh(config);
      assert.deepEqual([r.status, r.reason], ["reindexed", reason]);
      const graph = readJson(indexPathFor(config)) as { generator: string; nodes: { name: string }[] };
      assert.equal(graph.generator, GENERATOR);
      assert.ok(graph.nodes.some((n) => n.name === "a.ts"));
      assert.ok(!graph.nodes.some((n) => n.name === "stale.rs"));
    });
  }
});
