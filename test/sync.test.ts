// Sync lock: serialization, stale locks, timeouts.
import assert from "node:assert/strict";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { closeStores } from "../src/stores.ts";
import { ensureFresh, resetFreshness, withLock } from "../src/sync.ts";
import { gitRepo, gitShim, tempDir, writeFiles } from "./helpers.ts";

describe("withLock", () => {
  test("serializes holders and breaks stale locks of dead processes", async (t) => {
    const dir = tempDir(t);
    const lock = join(dir, "x.lock");
    const order: string[] = [];
    await Promise.all([
      withLock(lock, async () => {
        order.push("a1");
        await new Promise((r) => setTimeout(r, 50));
        order.push("a2");
      }),
      withLock(lock, async () => {
        order.push("b1");
      }),
    ]);
    assert.ok(order.join() === "a1,a2,b1" || order.join() === "b1,a1,a2");
    writeFiles(dir, { "x.lock": "999999999" });
    assert.equal(await withLock(lock, async () => "ok"), "ok");
  });

  test("times out when the lock is held by a live process", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    writeFiles(join(lock, ".."), { "x.lock": String(process.ppid) });
    await assert.rejects(
      withLock(lock, async () => 1, 300),
      /timed out waiting for index lock/,
    );
  });
});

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
