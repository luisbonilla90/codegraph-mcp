// Sync lock: serialization, stale locks, timeouts.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { closeStores } from "../src/access/graph-store/stores.ts";
import { indexPathFor, repoHash, statePathFor } from "../src/access/index-access.ts";
import { callTool } from "../src/clients/server.ts";
import type { GraphStore, Projection } from "../src/contracts/store.ts";
import { GENERATOR } from "../src/engines/indexing/ts-indexer.ts";
import { runIndexer } from "../src/managers/indexer.ts";
import { describeRoot, selectRoot } from "../src/managers/roots.ts";
import {
  CHECK_INTERVAL_MS,
  type SyncDeps,
  defaultSyncDeps,
  ensureFresh,
  resetFreshness,
} from "../src/managers/sync.ts";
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
    const deps = { ...defaultSyncDeps, now: () => 1000 }; // a frozen clock: the window never expires
    resetFreshness();
    assert.equal((await ensureFresh(config, {}, deps)).status, "reindexed");
    assert.equal((await ensureFresh(config, {}, deps)).reason, "checked recently");
    assert.equal((await ensureFresh(config, { recheck: true }, deps)).status, "fresh");
    writeFiles(repo.root, { "b.ts": "export const b = 1;\n" });
    assert.equal((await ensureFresh(config, {}, deps)).reason, "checked recently");
    const r = await ensureFresh(config, { recheck: true }, deps);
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

/**
 * A repo with a stand-in store and a clock that only moves when the test says so. `onLoad` runs inside each store
 * load, that is after the manifest was read and before the sync ends.
 */
function freshnessSetup(t: Parameters<typeof tempDir>[0]) {
  const repo = gitRepo(t, { "a.ts": "export const a = 1;\n" });
  const home = tempDir(t);
  const config = resolveConfig(
    repo.root,
    { CODEGRAPH_HOME: home, CODEGRAPH_REPO_ID: "fr", CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_INDEXER: "builtin" },
    os.homedir(),
  );
  const state = {
    clock: 100_000,
    loads: [] as string[][],
    onLoad: async (_load: number): Promise<void> => {},
  };
  const store = {
    loadedFrom: async () => config.directory,
    replaceRepo: async (p: Projection) => {
      const load = state.loads.push(p.nodes.map((n) => String(n.props.name)));
      await state.onLoad(load);
    },
  } as unknown as GraphStore;
  const deps: SyncDeps = { ...defaultSyncDeps, now: () => state.clock, store: async () => store };
  const sync = (options: { force?: boolean; recheck?: boolean } = {}) => ensureFresh(config, options, deps);
  const edit = () => writeFiles(repo.root, { "late.ts": "export const late = 1;\n" });
  resetFreshness();
  return { repo, config, state, deps, sync, edit };
}

/** A promise and the function that resolves it. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Holds each store load until the test releases it. */
function holdLoads(state: ReturnType<typeof freshnessSetup>["state"], count: number) {
  const holds = Array.from({ length: count }, () => ({ started: gate(), release: gate() }));
  state.onLoad = async (load) => {
    const hold = holds[load - 1];
    if (!hold) return;
    hold.started.open();
    await hold.release.opened;
  };
  return holds;
}

describe("ensureFresh after a failure", () => {
  const down = async (): Promise<void> => {
    throw new Error("store down");
  };

  test("an immediate retry after one failed load re-indexes and serves the new data", async (t) => {
    const { state, sync, edit } = freshnessSetup(t);
    await sync();
    edit();
    state.clock += CHECK_INTERVAL_MS;
    state.onLoad = down;
    await assert.rejects(sync(), { message: "store down" });
    state.onLoad = async () => {};
    const r = await sync();
    assert.deepEqual([r.status, r.reason], ["reindexed", "no previous index"]);
    assert.ok(state.loads.at(-1)?.includes("late.ts"));
  });

  test("a store that always fails makes every query fail", async (t) => {
    const { state, sync, edit } = freshnessSetup(t);
    await sync();
    edit();
    state.clock += CHECK_INTERVAL_MS;
    state.onLoad = down;
    for (let i = 0; i < 3; i++) await assert.rejects(sync(), { message: "store down" });
  });

  test("a failure also ends the window of an earlier successful check", async (t) => {
    const { state, sync, edit } = freshnessSetup(t);
    await sync();
    edit();
    state.onLoad = down;
    await assert.rejects(sync({ recheck: true }), { message: "store down" });
    await assert.rejects(sync(), { message: "store down" });
  });
});

describe("ensureFresh window", () => {
  test("is counted from the manifest read, so an edit made while re-indexing shows up", async (t) => {
    const { state, sync, edit } = freshnessSetup(t);
    state.onLoad = async (load) => {
      if (load !== 1) return;
      edit();
      state.clock += CHECK_INTERVAL_MS;
    };
    await sync();
    const r = await sync();
    assert.deepEqual([r.status, r.reason], ["reindexed", "files changed"]);
  });

  test("starts when the lock is held, not when the sync was asked for", async (t) => {
    const { config, state, sync } = freshnessSetup(t);
    mkdirSync(config.indexDir, { recursive: true });
    const lock = join(config.indexDir, `${repoHash(config.directory)}.lock`);
    writeFileSync(lock, String(process.ppid));
    const waiting = sync();
    state.clock += 60_000; // time spent waiting for the other process
    rmSync(lock);
    await waiting;
    assert.equal((await sync()).reason, "checked recently");
    state.clock += CHECK_INTERVAL_MS;
    assert.notEqual((await sync()).reason, "checked recently");
  });

  test("is not moved back by a sync that reports an older read", async (t) => {
    const { state, sync } = freshnessSetup(t);
    await sync();
    state.clock -= 10_000;
    await sync({ force: true });
    state.clock += 10_000;
    assert.equal((await sync()).reason, "checked recently");
  });
});

describe("ensureFresh with overlapping syncs", () => {
  test("a normal sync that ends during a forced one leaves the forced one to be joined", async (t) => {
    const { state, sync } = freshnessSetup(t);
    const [first, second] = holdLoads(state, 2);
    const normal = sync();
    await first.started.opened;
    const forced = sync({ force: true });
    first.release.open();
    await normal;
    await second.started.opened;
    assert.equal(sync(), forced);
    second.release.open();
    assert.equal((await forced).reason, "forced");
  });

  test("each forced sync re-indexes, also while another is running", async (t) => {
    const { state, sync } = freshnessSetup(t);
    const results = await Promise.all([sync({ force: true }), sync({ force: true })]);
    assert.deepEqual(
      results.map((r) => r.reason),
      ["forced", "forced"],
    );
    assert.equal(state.loads.length, 2);
  });

  for (const [caller, options, wait] of [
    ["a query made after the window", {}, CHECK_INTERVAL_MS],
    ["a recheck", { recheck: true }, 0],
  ] as const) {
    test(`${caller} does not take the result of a sync that has already read the files`, async (t) => {
      const { state, sync, edit } = freshnessSetup(t);
      const [first] = holdLoads(state, 1);
      const running = sync();
      await first.started.opened;
      edit();
      state.clock += wait;
      const late = sync(options);
      assert.notEqual(late, running);
      assert.equal(sync(), late, "a query joins the newest sync");
      first.release.open();
      assert.equal((await late).reason, "files changed");
      assert.ok(state.loads.at(-1)?.includes("late.ts"));
      await running;
    });
  }

  test("a sync queued behind one that fails still runs", async (t) => {
    const { state, sync } = freshnessSetup(t);
    const [first] = holdLoads(state, 1);
    const hold = state.onLoad;
    state.onLoad = async (load) => {
      await hold(load);
      if (load === 1) throw new Error("store down");
    };
    const running = sync();
    await first.started.opened;
    state.clock += CHECK_INTERVAL_MS;
    const late = sync();
    first.release.open();
    await assert.rejects(running, { message: "store down" });
    assert.equal((await late).status, "reindexed");
  });
});

/** Writes a.ts with a fixed mtime; `edit` then `revert` leaves its size and mtime exactly as before. */
function revertible(root: string) {
  const write = (content: string) => {
    writeFiles(root, { "a.ts": content });
    utimesSync(join(root, "a.ts"), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  };
  const original = "export const a = 1;\n";
  write(original);
  return { edit: () => write("export function late() {}\n"), revert: () => write(original) };
}

/** Names of the entities of a.ts according to the list_file_entities tool. */
async function listed(config: Parameters<typeof callTool>[0], deps: SyncDeps): Promise<string[]> {
  const r = await callTool(
    config,
    "list_file_entities",
    { path: "a.ts" },
    { store: deps.store, logger: deps.logger, sync: deps },
  );
  assert.notEqual(r.isError, true, r.content[0].text);
  return (JSON.parse(r.content[0].text) as { name: string }[]).map((e) => e.name);
}

describe("an index written but not completed", () => {
  test("is rebuilt after a failed store load, even when the edit is then reverted", async (t) => {
    const { repo, config, state, deps, sync } = freshnessSetup(t);
    const file = revertible(repo.root);
    await sync();
    file.edit();
    state.clock += CHECK_INTERVAL_MS;
    state.onLoad = async () => {
      throw new Error("store down");
    };
    await assert.rejects(sync(), { message: "store down" });
    state.onLoad = async () => {};
    file.revert();
    assert.ok(!(await listed(config, deps)).includes("late"));
    assert.equal(state.loads.length, 3, "the store is loaded again");
  });

  test("is rebuilt after --index-only, even when the edit is then reverted", async (t) => {
    const { repo, config, state, deps, sync } = freshnessSetup(t);
    const file = revertible(repo.root);
    await sync();
    file.edit();
    await runIndexer(config);
    file.revert();
    state.clock += CHECK_INTERVAL_MS;
    assert.ok(!(await listed(config, deps)).includes("late"));
    assert.equal((await sync({ recheck: true })).status, "fresh");
  });

  test("--index-only to another file leaves the repo's index trusted", async (t) => {
    const { config, sync } = freshnessSetup(t);
    await sync();
    await runIndexer(config, join(tempDir(t), "other.json"));
    assert.equal((await sync({ recheck: true })).status, "fresh");
  });

  test("is marked while it is built, so a killed process is noticed; after a failure no commit is reported", async (t) => {
    const { repo, config, state, sync, edit } = freshnessSetup(t);
    const commit = repo.git("rev-parse", "HEAD").trim();
    const facts = async () => {
      const { commit, dirty } = await describeRoot(config, await selectRoot(config, undefined));
      return [commit, dirty];
    };
    await sync();
    edit();
    state.clock += CHECK_INTERVAL_MS;
    state.onLoad = async () => {
      assert.equal((readJson(statePathFor(config)) as { incomplete?: boolean }).incomplete, true);
      // Another reader during the re-index still sees what the last complete one recorded.
      assert.deepEqual(await facts(), [commit, false]);
      throw new Error("store down");
    };
    await assert.rejects(sync(), { message: "store down" });
    assert.deepEqual(await facts(), [null, null]);
  });

  test("a mark left by a killed process means no previous index", async (t) => {
    const { config, sync } = freshnessSetup(t);
    await sync();
    const state = readJson(statePathFor(config)) as Record<string, unknown>;
    writeFileSync(statePathFor(config), JSON.stringify({ ...state, incomplete: true }));
    assert.equal((await sync({ recheck: true })).reason, "no previous index");
    assert.ok(!("incomplete" in (readJson(statePathFor(config)) as object)));
  });
});
