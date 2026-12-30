// Logging wiring: events from sync, stores and tool calls, with a recording fake Logger.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { repoHash } from "../src/access/index-access.ts";
import { type ServerDeps, callTool } from "../src/clients/server.ts";
import { defaultSyncDeps, ensureFresh, resetFreshness } from "../src/managers/sync.ts";
import { type Config, resolveConfig } from "../src/utilities/config.ts";
import { withLock } from "../src/utilities/fsutil.ts";
import { type LogFields, type LogLevel, type Logger, hashQuery } from "../src/utilities/logger.ts";
import { tempDir, writeFiles, writeSampleRepo } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];
type Rec = { level: string; event: string; fields: LogFields };
type Recorder = Logger & { records: Rec[] };

function recorder(): Recorder {
  const records: Rec[] = [];
  return {
    level: "debug" as LogLevel,
    records,
    event(level, event, fields = {}) {
      records.push({ level, event, fields });
    },
    close() {},
  };
}

const throwing: Logger = {
  level: "debug",
  event() {
    throw new Error("logger down");
  },
  close() {},
};

function configAt(t: TestContext, backend: "ladybug" | "none" = "ladybug"): Config {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  return resolveConfig(
    repo,
    {
      CODEGRAPH_HOME: join(base, "home"),
      CODEGRAPH_REPO_ID: "lg",
      CODEGRAPH_BACKEND: backend,
      CODEGRAPH_INDEXER: "builtin",
    },
    os.homedir(),
  );
}

function serverDeps(logger: Logger): ServerDeps {
  return { store: (c) => openStore(c, logger), logger };
}

const names = (r: Recorder) => r.records.map((x) => x.event);
const byEvent = (r: Recorder, event: string) => r.records.filter((x) => x.event === event);

describe("sync events", () => {
  test("a forced sync logs index.build, store.open, store.reload and sync; a fresh one only a debug sync", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const deps = { ...defaultSyncDeps, store: (c: Parameters<typeof openStore>[0]) => openStore(c, rec), logger: rec };

    await ensureFresh(config, { force: true }, deps);
    assert.deepEqual(names(rec), ["index.build", "store.open", "store.reload", "sync"]);
    const [build, open, reload, sync] = rec.records;
    assert.equal(build.level, "info");
    assert.equal(build.fields.files, 2);
    assert.equal(typeof build.fields.entities, "number");
    assert.equal(typeof build.fields.ms, "number");
    assert.ok((build.fields.rssMB as number) > 0);
    assert.equal(open.fields.kind, "ladybug");
    assert.equal(typeof open.fields.ms, "number");
    assert.equal(typeof reload.fields.nodes, "number");
    assert.ok((reload.fields.rels as number) > 0);
    assert.deepEqual(
      { ...sync.fields, ms: 0 },
      { status: "reindexed", reason: "forced", ms: 0, nodes: reload.fields.nodes, rels: reload.fields.rels },
    );

    rec.records.length = 0;
    resetFreshness();
    await ensureFresh(config, {}, deps);
    assert.deepEqual(rec.records, [
      { level: "debug", event: "sync", fields: { status: "fresh", ms: rec.records[0].fields.ms } },
    ]);
  });

  test("without a graph store the sync event carries no node or relationship counts", async (t) => {
    const config = configAt(t, "none");
    resetFreshness();
    const rec = recorder();
    await ensureFresh(config, { force: true }, { ...defaultSyncDeps, logger: rec });
    assert.deepEqual(names(rec), ["index.build", "sync"]);
    assert.deepEqual(Object.keys(rec.records[1].fields), ["status", "reason", "ms"]);
  });

  test("waiting for another process's lock logs lock.wait", async (t) => {
    const config = configAt(t, "none");
    resetFreshness();
    const lock = join(config.indexDir, `${repoHash(config.directory)}.lock`);
    writeFiles(config.indexDir, { [`${repoHash(config.directory)}.lock`]: String(process.ppid) });
    setTimeout(() => rmSync(lock, { force: true }), 250);
    const rec = recorder();
    await ensureFresh(config, { force: true }, { ...defaultSyncDeps, logger: rec });
    const waits = byEvent(rec, "lock.wait");
    assert.equal(waits.length, 1);
    assert.ok((waits[0].fields.ms as number) >= 150);
  });

  test("withLock reports the wait only to a callback, and only when it waited", async (t) => {
    const dir = tempDir(t);
    const lock = join(dir, "x.lock");
    const waits: number[] = [];
    const note = (ms: number): void => {
      waits.push(ms);
    };
    assert.equal(await withLock(lock, async () => "free", 1000, note), "free");
    assert.deepEqual(waits, []);
    writeFiles(dir, { "x.lock": String(process.ppid) });
    setTimeout(() => rmSync(lock, { force: true }), 200);
    await withLock(lock, async () => 1, 5000, note);
    assert.equal(waits.length, 1);
  });

  test("a throwing logger does not break a sync or a store open", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const r = await ensureFresh(
      config,
      { force: true },
      { ...defaultSyncDeps, logger: throwing, store: (c) => openStore(c, throwing) },
    );
    assert.equal(r.status, "reindexed");
    assert.equal(r.files, 2);
  });
});

describe("tool events", () => {
  test("tool.call (debug) and tool.result (info) wrap every tool; the unknown tool is ok:false", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const deps = serverDeps(rec);
    const found = await callTool(config, "find_entity", { name: "foo" }, deps);
    assert.notEqual(found.isError, true);
    const tool = rec.records.filter((r) => r.event.startsWith("tool."));
    assert.deepEqual(tool[0], { level: "debug", event: "tool.call", fields: { tool: "find_entity" } });
    assert.equal(tool[1].level, "info");
    assert.deepEqual({ ...tool[1].fields, ms: 0 }, { tool: "find_entity", ok: true, ms: 0 });
    assert.ok(names(rec).includes("sync"), "the server's logger reaches the sync it triggers");

    rec.records.length = 0;
    await callTool(config, "nope", {}, deps);
    assert.deepEqual(
      rec.records.map((r) => [r.event, r.fields.ok]),
      [
        ["tool.call", undefined],
        ["tool.result", false],
      ],
    );
  });

  test("index without a store records the sync: the next query is fresh, with one index.build", async (t) => {
    const config = configAt(t, "none");
    resetFreshness();
    const rec = recorder();
    const indexed = await callTool(config, "index", {}, serverDeps(rec));
    assert.notEqual(indexed.isError, true);
    assert.deepEqual(names(rec), ["tool.call", "index.build", "sync", "tool.result"]);
    resetFreshness();
    await callTool(config, "list_file_entities", { path: "src/app.py" }, serverDeps(rec));
    assert.equal(byEvent(rec, "index.build").length, 1);
    assert.deepEqual(
      byEvent(rec, "sync").map((r) => r.fields.status),
      ["reindexed", "fresh"],
    );
  });

  test("explicit sync dependencies keep their own logger", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const server = recorder();
    const sync = recorder();
    const deps: ServerDeps = { ...serverDeps(server), sync: { ...defaultSyncDeps, logger: sync } };
    await callTool(config, "index", {}, deps);
    assert.ok(names(sync).includes("sync"));
    assert.ok(!names(server).includes("sync"));
  });

  test("not-found and unexpected errors log an error event with the message", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const deps = serverDeps(rec);
    await callTool(config, "impact", { path: "src/none.js" }, deps);
    const notFound = byEvent(rec, "error")[0];
    assert.equal(notFound.level, "warn");
    assert.equal(notFound.fields.tool, "impact");
    assert.match(String(notFound.fields.message), /src\/none\.js/);

    rec.records.length = 0;
    await callTool(config, "find_entity", undefined, deps);
    const bad = byEvent(rec, "error")[0];
    assert.equal(bad.level, "error");
    assert.equal(bad.fields.errorClass, "Error");
    assert.equal(bad.fields.message, undefined, "non-domain errors log only their class");
    assert.equal(bad.fields.stack, undefined);
    assert.equal(byEvent(rec, "tool.result")[0].fields.ok, false);
  });

  test("a store failure logs only the error class, never its message or stack", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const failing: ServerDeps = {
      store: async () => {
        throw new TypeError("secret /home/x/path");
      },
      logger: rec,
    };
    await callTool(config, "impact", { path: "src/app.js" }, failing);
    const e = byEvent(rec, "error")[0];
    assert.equal(e.level, "error");
    assert.equal(e.fields.errorClass, "TypeError");
    assert.equal(JSON.stringify(e.fields).includes("secret"), false);
    const str: ServerDeps = {
      store: async () => {
        throw "plain string";
      },
      logger: rec,
    };
    rec.records.length = 0;
    const r = await callTool(config, "impact", { path: "src/app.js" }, str);
    assert.equal(r.isError, true);
    assert.equal(byEvent(rec, "error")[0].fields.errorClass, "String");
  });

  test("a throwing logger leaves tool output unchanged", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    const calls: [string, unknown][] = [
      ["find_entity", { name: "foo" }],
      ["impact", { path: "src/none.js" }],
      ["cypher_read", { query: "MATCH (n) SET n.x = 1" }],
      ["nope", {}],
    ];
    for (const [name, args] of calls) {
      resetFreshness();
      const quiet = await callTool(config, name, args);
      resetFreshness();
      const loud = await callTool(config, name, args, serverDeps(throwing));
      assert.deepEqual(loud, quiet, name);
    }
  });
});

describe("cypher_read logging", () => {
  const MARK = "SECRETMARKER";
  const accepted = `MATCH (n:CodeNode {repo: $repo}) WHERE n.name = $p RETURN n.name AS ${MARK}_alias`;
  const rejected = `MATCH (n:CodeNode) SET n.${MARK}_prop = 1`;
  const failing = `MATCH (n:CodeNode {repo: $repo}) RETURN n.${MARK}_nope AS x`;

  test("logs only the query hash and accepted/rejected, never the query or its error message", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const deps = serverDeps(rec);

    const ok = await callTool(config, "cypher_read", { query: accepted, params: { p: `${MARK}_param` } }, deps);
    assert.notEqual(ok.isError, true);
    const okResult = byEvent(rec, "tool.result")[0];
    assert.deepEqual(okResult.fields, {
      tool: "cypher_read",
      ok: true,
      ms: okResult.fields.ms,
      ...hashQuery(accepted),
      guard: "accepted",
      rows: 0,
      truncated: false,
    });

    rec.records.length = 0;
    const bad = await callTool(config, "cypher_read", { query: rejected }, deps);
    assert.equal(bad.isError, true);
    const reject = byEvent(rec, "guard.reject")[0];
    assert.equal(reject.level, "warn");
    assert.deepEqual(reject.fields, {
      tool: "cypher_read",
      errorClass: "UnsafeQueryError",
      code: "guard",
      hash: hashQuery(rejected).hash,
    });
    assert.equal(byEvent(rec, "tool.result")[0].fields.guard, "rejected");

    rec.records.length = 0;
    const broken = await callTool(config, "cypher_read", { query: failing }, deps);
    assert.equal(broken.isError, true);
    const err = byEvent(rec, "error")[0];
    assert.deepEqual(Object.keys(err.fields).sort(), ["code", "errorClass", "hash", "tool"]);
    assert.equal(err.fields.hash, hashQuery(failing).hash);

    rec.records.length = 0;
    await callTool(config, "cypher_read", { query: 42 }, deps); // invalid arguments: no query to hash
    assert.deepEqual(
      { ...byEvent(rec, "error")[0].fields },
      { tool: "cypher_read", errorClass: "Error", code: "invalid-args", hash: undefined },
    );
  });

  test("the query text appears in no record at any level", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const deps = serverDeps(rec);
    for (const query of [accepted, rejected, failing]) {
      await callTool(config, "cypher_read", { query, params: { p: `${MARK}_param` } }, deps);
    }
    assert.ok(rec.records.length > 6);
    assert.ok(!JSON.stringify(rec.records).includes(MARK), JSON.stringify(rec.records));
  });
});

describe("error codes", () => {
  test("every error event of a tool carries a code from the fixed list", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    writeFiles(config.directory, { "src/x.rs": "fn x() {}\n" });
    const rec = recorder();
    const deps = serverDeps(rec);
    const calls: [string, unknown, string][] = [
      ["impact", { path: "src/none.js" }, "file-not-found"],
      ["list_file_entities", { path: "src/none.js" }, "file-not-found"],
      ["impact", { path: "src/x.rs" }, "not-indexed"],
      ["impact", { path: "src/util.js", name: "nope" }, "entity-not-found"],
      ["list_entity_relationships", { path: "src/util.js", name: "nope" }, "entity-not-found"],
      ["find_entity", {}, "invalid-args"],
      ["find_entity", { name: "foo", worktree: "nope" }, "invalid-worktree"],
      ["diff_vs_base", {}, "not-a-repo"],
    ];
    for (const [name, args, code] of calls) {
      rec.records.length = 0;
      await callTool(config, name, args, deps);
      assert.deepEqual(
        byEvent(rec, "error").map((r) => r.fields.code),
        [code],
        `${name} ${JSON.stringify(args)}`,
      );
    }

    rec.records.length = 0;
    await callTool(configAt(t, "none"), "find_entity", { name: "foo" }, deps);
    assert.equal(byEvent(rec, "error")[0].fields.code, "no-store");
  });

  test("an unknown error, or one with a code of its own, gets the generic code", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    for (const thrown of [new TypeError("x"), Object.assign(new Error("x"), { code: "EACCES" }), "x", null]) {
      resetFreshness();
      const rec = recorder();
      const failing: ServerDeps = {
        store: async () => {
          throw thrown;
        },
        logger: rec,
      };
      await callTool(config, "find_entity", { name: "foo" }, failing);
      assert.equal(byEvent(rec, "error")[0].fields.code, "internal");
    }
  });

  test("cypher_read says guard, parse or engine, never the engine's message", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    resetFreshness();
    const rec = recorder();
    const deps = serverDeps(rec);
    const cases: [string, string][] = [
      ["MATCH (n:CodeNode) SET n.x = 1", "guard"],
      ["MATCH (n:CodeNode RETURN n", "parse"],
      ["MATCH (n:CodeNode) RETURN n.SECRETMARKER", "parse"],
      ["UNWIND [0] AS SECRETMARKER RETURN 1 % SECRETMARKER AS x", "engine"],
    ];
    for (const [query, code] of cases) {
      rec.records.length = 0;
      const r = await callTool(config, "cypher_read", { query }, deps);
      assert.equal(r.isError, true);
      const event = rec.records.find((x) => x.event === "error" || x.event === "guard.reject") as Rec;
      assert.equal(event.fields.code, code, query);
      assert.deepEqual(Object.keys(event.fields).sort(), ["code", "errorClass", "hash", "tool"]);
      assert.ok(!JSON.stringify(rec.records).includes("SECRETMARKER"));
    }
  });
});

describe("store.open", () => {
  test("is logged once per target, on a cache miss", async (t) => {
    const config = configAt(t);
    t.after(() => closeStores());
    const rec = recorder();
    const a = await openStore(config.store as NonNullable<Config["store"]>, rec);
    assert.equal(await openStore(config.store as NonNullable<Config["store"]>, rec), a);
    assert.deepEqual(names(rec), ["store.open"]);
  });
});
