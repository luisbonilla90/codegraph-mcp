// LadybugDB backend: always runs (embedded, temp dirs, no server). Shared store contract plus
// Ladybug-specific behaviour: typed columns, atomic file swap, reopen on change, read-only guard.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  type ColumnType,
  LadybugStore,
  dbFileName,
  plain,
  toColumns,
  writerBufferBytes,
} from "../src/access/graph-store/ladybug.ts";
import { buildProjection } from "../src/access/graph-store/projection.ts";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { statePathFor } from "../src/access/index-access.ts";
import type { Graph } from "../src/contracts/graph.ts";
import { ensureFresh, resetFreshness } from "../src/managers/sync.ts";
import { resolveConfig } from "../src/utilities/config.ts";
import { tempDir, writeFiles } from "./helpers.ts";
import { storeContract } from "./store-contract.ts";

storeContract({
  name: "LadybugDB",
  skip: false,
  storeConfig: (base) => ({ kind: "ladybug", dir: join(base, "ladybug") }),
  filesQuery: "MATCH (f:CodeNode) WHERE f.repo = $repo AND f.kind = 'File' RETURN f.file AS file ORDER BY file LIMIT 2",
  testFlagsQuery:
    "MATCH (f:CodeNode) WHERE f.repo = $repo AND f.kind = 'File' AND f.isTest = true RETURN f.file AS file, f.testEntry AS entry ORDER BY file",
  dropRepo: async (g, repo) => {
    rmSync((g as LadybugStore).fileFor(repo), { force: true });
  },
  cleanup: async () => {},
});

const graph = (fn: string): Graph & { path: string; generator: string } => ({
  path: "/r",
  generator: "g",
  nodes: [
    { id: "root", name: "", type: "Folder", data: {} },
    { id: "f1", name: "a.ts", type: "File", parent_id: "root", data: { isTest: false, external: ["fs"] } },
    {
      id: "e1",
      name: fn,
      type: "Function",
      parent_id: "f1",
      file_id: "f1",
      data: { qname: fn, start: 1, end: 3, cc: 2, odd: "x", cc2: [1, 2] },
    },
    {
      id: "e2",
      name: "B",
      type: "Gizmo",
      parent_id: "f1",
      file_id: "f1",
      data: { qname: "B", start: "1" } as unknown as Record<string, number>,
    },
  ],
  links: [
    { source_id: "e1", target_id: "e2", type: "Call", data: { count: 2, line: 1, odd: true } },
    { source_id: "e2", target_id: "e1", type: "Weird-Link" },
  ],
});

describe("LadybugStore", () => {
  test("toColumns types known columns and keeps the rest in extra", () => {
    const cols = (...c: [string, string, ColumnType][]) => c;
    assert.deepEqual(
      toColumns({ count: 2.7, line: "x", odd: true }, cols(["count", "count", "INT64"], ["line", "line", "INT64"])),
      {
        count: 2,
        line: null,
        extra: '{"line":"x","odd":true}',
      },
    );
    assert.deepEqual(toColumns({ external: ["a", 1] }, cols(["external", "external", "STRING[]"])), {
      external: null,
      extra: '{"external":["a",1]}',
    });
    assert.deepEqual(toColumns({ flag: false, ok: "s" }, cols(["flag", "flag", "BOOLEAN"], ["ok", "ok", "STRING"])), {
      flag: false,
      ok: "s",
      extra: null,
    });
  });

  test("dbFileName is readable, safe and unique per repo id", () => {
    assert.match(dbFileName("repo_a"), /^repo_a-[0-9a-f]{12}\.lbug$/);
    assert.match(dbFileName("../../etc/passwd"), /^\.\._\.\._etc_passwd-[0-9a-f]{12}\.lbug$/);
    assert.notEqual(dbFileName("a/b"), dbFileName("a_b"));
  });

  test("load: unknown kinds and link types, extra properties, private file, no leftovers", async (t) => {
    const dir = join(tempDir(t), "lb");
    const s = new LadybugStore(dir);
    try {
      await s.replaceRepo(buildProjection(graph("foo"), "r"));
      assert.deepEqual(readdirSync(dir), [dbFileName("r")]);
      assert.equal(statSync(s.fileFor("r")).mode & 0o777, 0o600);
      const rows = await s.rawQuery(
        "r",
        "MATCH (n:CodeNode) WHERE n.repo = $repo RETURN n.id AS id, n.kind AS kind, n.startLine AS s, n.extra AS extra ORDER BY id",
        { repo: "r" },
        {},
      );
      assert.deepEqual(rows.slice(0, 2), [
        { id: "e1", kind: "Function", s: 1, extra: '{"odd":"x","cc2":[1,2]}' },
        { id: "e2", kind: "Gizmo", s: null, extra: '{"start":"1"}' },
      ]);
      const rels = await s.rawQuery(
        "r",
        "MATCH (a:CodeNode)-[r]->(b:CodeNode) WHERE a.repo = $repo AND label(r) <> 'CONTAINS' RETURN label(r) AS t, r.count AS c, r.extra AS x ORDER BY t",
        { repo: "r" },
        {},
      );
      assert.deepEqual(rels, [
        { t: "CALLS", c: 2, x: '{"odd":true}' },
        { t: "WEIRD_LINK", c: null, x: null },
      ]);
      assert.deepEqual(await s.externalPackages("r", ["a.ts"]), ["fs"]);
      assert.equal(s.dialect, "ladybug");
    } finally {
      await s.close();
    }
  });

  test("readers reopen after a reload and forget a deleted repo; missing repo reads are empty", async (t) => {
    const dir = join(tempDir(t), "lb");
    const writer = new LadybugStore(dir);
    const reader = new LadybugStore(dir);
    try {
      assert.equal(await reader.loadedFrom("r"), null);
      assert.deepEqual(await reader.findByName("r", "foo", 5), []);
      assert.deepEqual(await reader.rawQuery("r", "RETURN 1 AS x", {}, {}), []);
      await writer.replaceRepo(buildProjection(graph("foo"), "r"));
      assert.equal((await reader.findByName("r", "foo", 5)).length, 1);
      await writer.replaceRepo(buildProjection(graph("bar"), "r"));
      assert.deepEqual(await reader.findByName("r", "foo", 5), []);
      assert.equal((await reader.findByName("r", "bar", 5))[0]?.qname, "bar");
      rmSync(writer.fileFor("r"));
      assert.equal(await reader.loadedFrom("r"), null);
      writeFileSync(writer.fileFor("r"), "not a database");
      assert.equal(await reader.loadedFrom("r"), null, "an unopenable file reads as not loaded");
    } finally {
      await writer.close();
      await reader.close();
    }
  });

  test("raw queries: need the repo, must be read-only, honour maxRows", async (t) => {
    const s = new LadybugStore(join(tempDir(t), "lb"));
    try {
      await s.replaceRepo(buildProjection(graph("foo"), "r"));
      await assert.rejects(s.rawQuery("r", "MATCH (n:CodeNode) SET n.name = 'x'", {}, {}), /SET/);
      await assert.rejects(s.rawQuery("r", "WITH '//' AS x LOAD FROM '/etc/hostname' RETURN *", {}, {}), /LOAD/);
      await assert.rejects(s.rawQuery("r", "MATCH (n:Nope) RETURN n", {}, {}), { code: "parse", message: /Nope/ });
      await assert.rejects(s.rawQuery("r", "UNWIND [0] AS z RETURN 1 % z AS x", {}, {}), { code: "engine" });
      await assert.rejects(
        s.rawQuery(
          "r",
          "UNWIND range(1, 20000) AS a UNWIND range(1, 20000) AS b RETURN sum(a * b) AS s",
          {},
          {
            timeoutMs: 20,
          },
        ),
        { code: "timeout" },
      );
      assert.equal((await s.rawQuery("r", "UNWIND range(1, 50) AS x RETURN x", {}, { maxRows: 3 })).length, 3);
      assert.deepEqual(await s.rawQuery("r", "MATCH (n:CodeNode) RETURN sum(n.cc) AS s, count(*) AS c", {}, {}), [
        { s: 2, c: 4 },
      ]);
      assert.deepEqual(await s.rawQuery("r", "RETURN $repo AS r", { repo: "spoofed" }, {}), [{ r: "r" }]);
      assert.deepEqual(await s.rawQuery("r", "RETURN 1 AS x", {}, { timeoutMs: 5000 }), [{ x: 1 }]);
      assert.deepEqual(await s.fileHistory("r", ["nothing.ts"]), { commits: 0, churn: 0 });
      assert.deepEqual(await s.fileHistory("unknown-repo", ["a.ts"]), { commits: 0, churn: 0 });
    } finally {
      await s.close();
    }
  });

  test("repeated queries do not exhaust the reader's buffer pool", async (t) => {
    const s = new LadybugStore(join(tempDir(t), "lb"));
    try {
      const nodes = Array.from({ length: 5000 }, (_, i) => ({ id: `f${i}`, name: `f${i}.ts`, type: "File", data: {} }));
      await s.replaceRepo(buildProjection({ path: "/r", generator: "g", nodes, links: [] }, "r"));
      const sorted = "MATCH (n:CodeNode) RETURN n.name AS name ORDER BY name";
      for (let i = 0; i < 200; i++) {
        assert.equal((await s.searchByName("r", "f1", 5)).length, 5);
        assert.equal((await s.rawQuery("r", sorted, {}, { maxRows: 5 })).length, 5);
      }
    } finally {
      await s.close();
    }
  });

  test("a failed load leaves the previous database untouched and no temp files", async (t) => {
    const dir = join(tempDir(t), "lb");
    const s = new LadybugStore(dir);
    try {
      await s.replaceRepo(buildProjection(graph("foo"), "r"));
      const broken = buildProjection(graph("foo"), "r");
      broken.nodes.push({ ...broken.nodes[0] }); // duplicate primary key
      await assert.rejects(s.replaceRepo(broken));
      assert.deepEqual(readdirSync(dir), [dbFileName("r")]);
      assert.equal((await s.findByName("r", "foo", 5)).length, 1);
    } finally {
      await s.close();
    }
  });

  test("git history: commits, churn and co-changes per file", async (t) => {
    const g = graph("foo");
    g.nodes.push({ id: "f2", name: "b.ts", type: "File", parent_id: "root", data: {} });
    const s = new LadybugStore(join(tempDir(t), "lb"));
    try {
      await s.replaceRepo(
        buildProjection(g, "r", {
          head: "h1",
          files: new Map([["a.ts", { commits: 4, churn: 9, authors: 2, lastChange: 7 }]]),
          coChanges: [{ a: "a.ts", b: "b.ts", count: 3 }],
        }),
      );
      assert.deepEqual(await s.fileHistory("r", ["a.ts", "b.ts"]), { commits: 4, churn: 9 });
      assert.deepEqual(await s.coChanges("r", ["b.ts"], 5), [{ file: "a.ts", coChanges: 3 }]);
      assert.deepEqual(await s.rawQuery("r", "MATCH (r:CodeRepo) RETURN r.head AS head", {}, {}), [{ head: "h1" }]);
    } finally {
      await s.close();
    }
  });

  test("concurrent operations on one repo are serialized (no shared-timeout or double-open races)", async (t) => {
    const s = new LadybugStore(join(tempDir(t), "lb"));
    try {
      await s.replaceRepo(buildProjection(graph("foo"), "r"));
      const slow = s.rawQuery("r", "UNWIND range(1, 3000000) AS x RETURN sum(x) AS s", {}, { timeoutMs: 20_000 });
      const fast = s.rawQuery("r", "RETURN 1 AS one", {}, { timeoutMs: 1 });
      const [a, b] = await Promise.all([slow, fast.catch((e: Error) => e.message)]);
      assert.deepEqual(a, [{ s: 4500001500000 }], "the slow query is not interrupted by the other's timeout");
      assert.ok(Array.isArray(b) || /Interrupted/.test(String(b)));
      const reads = await Promise.all([s.loadedFrom("r"), s.loadedFrom("r"), s.findByName("r", "foo", 1)]);
      assert.deepEqual(reads.slice(0, 2), ["/r", "/r"]);
    } finally {
      await s.close();
    }
  });

  test("stale build directories of dead processes are swept; live ones are kept", async (t) => {
    const dir = join(tempDir(t), "lb");
    mkdirSync(join(dir, ".build-999999999-abc"), { recursive: true });
    mkdirSync(join(dir, `.build-${process.ppid}-def`), { recursive: true });
    const s = new LadybugStore(dir);
    try {
      await s.replaceRepo(buildProjection(graph("foo"), "r"));
      assert.deepEqual(readdirSync(dir).sort(), [`.build-${process.ppid}-def`, dbFileName("r")].sort());
    } finally {
      await s.close();
    }
  });

  test("plain() makes engine values JSON-safe; writer buffer scales with the graph", () => {
    const d = new Date("2026-01-02T03:04:05Z");
    assert.deepEqual(plain({ a: 5n, b: [2n ** 60n], c: d, n: null, u: new Uint8Array([1]) }), {
      a: 5,
      b: ["1152921504606846976"],
      c: "2026-01-02T03:04:05.000Z",
      n: null,
      u: new Uint8Array([1]),
    });
    assert.equal(writerBufferBytes(10), 256 * 1024 * 1024);
    assert.equal(writerBufferBytes(10_000_000), 1024 * 1024 * 1024);
  });

  test("a store that fails to open is not cached", async () => {
    const bad = { kind: "ladybug" as const, dir: "relative/dir" };
    await assert.rejects(openStore(bad), /must be absolute/);
    await assert.rejects(openStore(bad), /must be absolute/);
  });

  test("openStore reuses one store per target; closeStores closes them", async (t) => {
    const cfg = { kind: "ladybug" as const, dir: join(tempDir(t), "lb") };
    const a = await openStore(cfg);
    assert.equal(await openStore(cfg), a);
    await closeStores();
    assert.notEqual(await openStore(cfg), a);
    await closeStores();
    assert.equal(existsSync(cfg.dir), false, "nothing is created until a load");
  });
});

describe("sync coordination (embedded store)", () => {
  test("concurrent checks share one run, a forced one does not, and an outdated state file is ignored", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, { "a.ts": "export const a = 1;\n" });
    const config = resolveConfig(
      repo,
      { CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_REPO_ID: "sync-r", CODEGRAPH_BACKEND: "ladybug" },
      os.homedir(),
    );
    t.after(() => closeStores());
    const first = ensureFresh(config);
    assert.equal(ensureFresh(config), first, "a check while one is running joins it");
    const forced = ensureFresh(config, { force: true });
    assert.notEqual(forced, first, "force starts its own run");
    const [a, b] = await Promise.all([first, forced]);
    assert.equal(a.status, "reindexed");
    assert.equal(b.reason, "forced");

    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "fresh");
    const state = JSON.parse(readFileSync(statePathFor(config), "utf-8"));
    writeFileSync(statePathFor(config), JSON.stringify({ ...state, version: state.version + 100 }));
    resetFreshness();
    assert.equal((await ensureFresh(config)).reason, "no previous index");
    writeFileSync(statePathFor(config), JSON.stringify({ ...state, generator: "other" }));
    resetFreshness();
    assert.equal((await ensureFresh(config)).reason, "indexer changed");
    writeFileSync(statePathFor(config), JSON.stringify({ ...state, store: "elsewhere" }));
    resetFreshness();
    assert.equal((await ensureFresh(config)).reason, "graph store changed");
  });
});
