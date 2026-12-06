// Sync lock: serialization, stale locks, timeouts.
import assert from "node:assert/strict";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { closeStores } from "../src/stores.ts";
import { ensureFresh, resetFreshness } from "../src/sync.ts";
import { gitRepo, gitShim, tempDir, writeFiles } from "./helpers.ts";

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
      process.platform,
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
    assert.equal(logs().length, 2);
  });
});

describe("ensureFresh recheck", () => {
  test("recheck skips the recent-check shortcut but re-indexes only when something changed", async (t) => {
    const repo = gitRepo(t, { "a.ts": "export const a = 1;\n" });
    const config = resolveConfig(
      repo.root,
      { CODEGRAPH_HOME: tempDir(t), CODEGRAPH_REPO_ID: "s3", CODEGRAPH_BACKEND: "none", CODEGRAPH_INDEXER: "builtin" },
      process.platform,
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
      process.platform,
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
