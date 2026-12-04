// Neo4j projection + query tools. Unit tests use a recording fake Db; the integration suite
// runs against a real Neo4j when credentials are available (env NEO4J_PASSWORD or
// ~/.codegraph/neo4j.env) and is skipped otherwise. It uses a unique repo id and deletes it after.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import neo4j from "neo4j-driver";
import { type Config, resolveConfig, resolveNeo4j } from "../src/config.ts";
import { gitHead, parseLog, readHistory } from "../src/git.ts";
import type { Graph } from "../src/graph.ts";
import {
  type Db,
  type Row,
  loadProjection,
  moduleOf,
  nodeLabel,
  nodeProperties,
  openDb,
  relType,
  toPlain,
} from "../src/neo4j.ts";
import { MAX_VISITED, cypherRead, dependencies, estimateChange, findEntity, impact, testsFor } from "../src/queries.ts";
import { callTool } from "../src/server.ts";
import { ensureFresh, resetFreshness, statePathFor, withLock } from "../src/sync.ts";
import { buildIndex } from "../src/ts-indexer.ts";
import { envFor, installFakeBinary, readJson, tempDir, writeFiles } from "./helpers.ts";

class FakeDb implements Db {
  writes: { query: string; params: Row }[] = [];
  autos: { query: string; params: Row }[] = [];
  reads: Row[][] = [];
  closed = 0;
  async write(query: string, params: Row = {}) {
    this.writes.push({ query, params });
  }
  async autoCommit(query: string, params: Row = {}) {
    this.autos.push({ query, params });
  }
  async read(_query?: string, _params?: Row): Promise<Row[]> {
    return this.reads.shift() ?? [];
  }
  async close() {
    this.closed++;
  }
}

describe("projection helpers", () => {
  test("relType maps index link types and normalizes unknown ones", () => {
    assert.equal(relType("Call"), "CALLS");
    assert.equal(relType("Override"), "OVERRIDES");
    assert.equal(relType("ImportSource"), "IMPORTS_FROM");
    assert.equal(relType("someWeird-type"), "SOME_WEIRD_TYPE");
    assert.equal(relType("9lives"), "_9LIVES");
    assert.equal(relType(undefined), "RELATED_TO");
  });

  test("nodeLabel whitelists labels", () => {
    assert.equal(nodeLabel("Method"), "Method");
    assert.equal(nodeLabel("Evil`) DETACH DELETE n //"), "Entity");
    assert.equal(nodeLabel(undefined), "Entity");
  });

  test("moduleOf", () => {
    assert.equal(moduleOf("index.ts"), ".");
    assert.equal(moduleOf("lib/a.ts"), "lib");
    assert.equal(moduleOf("src/a.ts"), "src");
    assert.equal(moduleOf("src/api/a.ts"), "src/api");
    assert.equal(moduleOf("packages/core/src/a.ts"), "packages/core");
  });

  test("nodeProperties keeps scalars and homogeneous lists, never content/children", () => {
    const props = nodeProperties(
      {
        id: "x",
        name: "f",
        type: "Function",
        data: {
          children: ["a"],
          content: "secret()",
          start: 1,
          cc: 2,
          flags: ["a", "b"],
          mixed: [1, "a"],
          obj: { a: 1 },
        },
      },
      "repo",
      "src/a.ts",
    );
    assert.deepEqual(props, {
      id: "x",
      repo: "repo",
      kind: "Function",
      name: "f",
      file: "src/a.ts",
      module: "src",
      qname: "f",
      start: 1,
      cc: 2,
      flags: ["a", "b"],
    });
  });

  test("toPlain converts driver values", () => {
    assert.deepEqual(toPlain({ a: [1, null, "x"], b: undefined }), { a: [1, null, "x"], b: null });
    const node = new neo4j.types.Node(neo4j.int(1), ["CodeNode"], { name: "f", n: neo4j.int(7) }, "e1");
    const node2 = new neo4j.types.Node(neo4j.int(2), ["CodeNode"], { name: "g" }, "e2");
    const rel = new neo4j.types.Relationship(
      neo4j.int(3),
      neo4j.int(1),
      neo4j.int(2),
      "CALLS",
      { count: 1 },
      "r",
      "e1",
      "e2",
    );
    assert.deepEqual(toPlain(node), { labels: ["CodeNode"], properties: { name: "f", n: 7 } });
    assert.deepEqual(toPlain(rel), { type: "CALLS", properties: { count: 1 } });
    const path = new neo4j.types.Path(node, node2, [new neo4j.types.PathSegment(node, rel, node2)]);
    assert.deepEqual(toPlain(path), [
      {
        start: { labels: ["CodeNode"], properties: { name: "f", n: 7 } },
        relationship: { type: "CALLS", properties: { count: 1 } },
        end: { labels: ["CodeNode"], properties: { name: "g" } },
      },
    ]);
    assert.equal(toPlain(new neo4j.types.Date(2026, 11, 30)), "2026-11-30");
  });
});

describe("loadProjection (fake db)", () => {
  test("wipes the repo, creates nodes by label and relationships by type, links co-changes", async () => {
    const graph: Graph & { path: string } = {
      path: "/r",
      nodes: [
        { id: "root", name: "", type: "Folder", data: { children: ["f1", "f2"] } },
        { id: "f1", name: "a.ts", type: "File", parent_id: "root", data: { children: ["e1"], isTest: false } },
        { id: "f2", name: "b.ts", type: "File", parent_id: "root", data: { children: [] } },
        {
          id: "e1",
          name: "foo",
          type: "Function",
          parent_id: "f1",
          file_id: "f1",
          data: { qname: "foo", content: "x" },
        },
      ],
      links: [
        { source_id: "e1", target_id: "e1", type: "Call", data: { count: 2, nested: { x: 1 } } },
        { source_id: "e1", target_id: "missing", type: "Call" },
      ],
    };
    const db = new FakeDb();
    const stats = await loadProjection(db, graph, "r1", {
      head: "abc",
      files: new Map([["a.ts", { commits: 3, churn: 10, authors: 1, lastChange: 5 }]]),
      coChanges: [{ a: "a.ts", b: "b.ts", count: 4 }],
    });
    assert.deepEqual(stats, { nodes: 4, relationships: { CALLS: 1, CONTAINS: 3, CO_CHANGES: 1 } });
    assert.match(db.autos[0].query, /DETACH DELETE n/);
    assert.deepEqual(db.autos[0].params, { repo: "r1" });
    const fileWrite = db.writes.find((w) => w.query.includes(":`File`"));
    const rows = fileWrite?.params.rows as Row[];
    assert.deepEqual(rows[0], {
      id: "f1",
      repo: "r1",
      kind: "File",
      name: "a.ts",
      file: "a.ts",
      module: ".",
      isTest: false,
      commits: 3,
      churn: 10,
      authors: 1,
      lastChange: 5,
    });
    assert.equal(rows[1].commits, 0);
    const fnRows = db.writes.find((w) => w.query.includes(":`Function`"))?.params.rows as Row[];
    assert.equal(fnRows[0].content, undefined);
    assert.equal(fnRows[0].isTest, false, "entities inherit isTest from their file");
    const calls = db.writes.find((w) => w.query.includes("`CALLS`"))?.params.rows as Row[];
    assert.deepEqual(calls, [{ s: "e1", t: "e1", p: { count: 2 } }]);
    const repoWrite = db.writes[db.writes.length - 1];
    assert.deepEqual(repoWrite.params.roots, ["root"]);
    assert.equal(repoWrite.params.head, "abc");
  });
});

describe("git history parsing", () => {
  test("commits, churn, authors, last change and co-changes", () => {
    const log = [
      "@@h1\t100\talice@x",
      "",
      "1\t2\ta.ts",
      "3\t0\tb.ts",
      "-\t-\timg.png",
      "@@h2\t200\tbob@x",
      "",
      "5\t5\ta.ts",
      "1\t1\tb.ts",
      "@@h3\t300\talice@x",
      "",
      "1\t0\ta.ts",
      "@@h4\t400\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
      "@@h5\t500\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
      "@@h6\t600\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
    ].join("\n");
    const { files, coChanges } = parseLog(log, (p) => p.endsWith(".ts"));
    assert.deepEqual(files.get("a.ts"), { commits: 3, churn: 14, authors: 2, lastChange: 300 });
    assert.deepEqual(files.get("b.ts"), { commits: 2, churn: 5, authors: 2, lastChange: 200 });
    assert.equal(files.has("img.png"), false);
    assert.deepEqual(coChanges, [
      { a: "c.ts", b: "d.ts", count: 3 },
      { a: "a.ts", b: "b.ts", count: 2 },
    ]);
  });

  test("huge commits are ignored for coupling", () => {
    const lines = ["@@h\t1\ta"];
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    lines.push("@@h2\t2\ta");
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    assert.deepEqual(parseLog(lines.join("\n"), () => true).coChanges, []);
  });
});

describe("git history from a real repository", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      stdio: "ignore",
    });

  test("readHistory reports per-file history and co-changes; undefined outside git", async (t) => {
    const root = tempDir(t);
    if (await gitHead(root)) return t.skip("tmpdir is inside a git work tree");
    assert.equal(await readHistory(root, () => true), undefined);
    git(root, "init", "-q");
    writeFiles(root, { "a.ts": "1\n", "b.ts": "1\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    writeFiles(root, { "a.ts": "1\n2\n", "b.ts": "1\n2\n" });
    git(root, "commit", "-qam", "two");
    const h = await readHistory(root, (p) => p.endsWith(".ts"));
    assert.equal(h?.head, await gitHead(root));
    assert.deepEqual(h?.files.get("a.ts")?.commits, 2);
    assert.deepEqual(h?.coChanges, [{ a: "a.ts", b: "b.ts", count: 2 }]);
  });
});

/** Db answering each curated query from a script, so every heuristic branch can be driven. */
class ScriptedDb extends FakeDb {
  script: (query: string, params: Row) => Row[];
  constructor(script: (query: string, params: Row) => Row[]) {
    super();
    this.script = script;
  }
  override async read(query: string, params: Row = {}) {
    return this.script(query, params);
  }
}

function scripted(opts: {
  target: Row;
  dependents: Row[];
  importers?: Row[];
  commits?: number;
  coupling?: Row[];
}): ScriptedDb {
  return new ScriptedDb((q, p) => {
    if (q.includes("n.kind <> 'File' AND (n.name = $name")) return [opts.target];
    if (q.includes("UNWIND $frontier AS tid")) {
      return (p.frontier as string[]).includes(opts.target.id as string) ? opts.dependents : [];
    }
    if (q.includes("[:IMPORTS]->(b:CodeNode:File {repo: $repo})")) {
      return (p.frontier as string[]).includes(opts.target.file as string) ? (opts.importers ?? []) : [];
    }
    if (q.includes("sum(coalesce(f.commits")) return [{ commits: opts.commits ?? 0, churn: 5 }];
    if (q.includes("CO_CHANGES")) return opts.coupling ?? [];
    return [];
  });
}

describe("estimateChange heuristic (scripted db)", () => {
  const target = {
    id: "t",
    kind: "Function",
    file: "src/core/a.ts",
    qname: "f",
    cc: 25,
    exported: true,
    module: "src/core",
    loc: 30,
  };
  const dep = (i: number, module: string, isTest = false) => ({
    id: `d${i}`,
    kind: "Function",
    file: isTest ? `test/t${i}.ts` : `${module}/f${i}.ts`,
    qname: `g${i}`,
    module,
    isTest,
  });

  test("large, cross-module, complex, untested hotspot with hidden coupling is XL", async () => {
    const dependents = Array.from({ length: 20 }, (_, i) => dep(i, i % 2 ? "src/api" : "src/web"));
    const db = scripted({ target, dependents, commits: 12, coupling: [{ file: "docs/x.ts", coChanges: 3 }] });
    const r = await estimateChange(db, "r", [
      { path: "src/core/a.ts", name: "f" },
      { path: "src/core/a.ts", name: "f" },
    ]);
    assert.equal(r.signals.targets, 2);
    assert.equal(r.size, "XL");
    assert.deepEqual(r.reasons, [
      "20 dependent files (>15)",
      "dependents in 2 other modules: src/api, src/web",
      "exported API used across modules",
      "very complex target (cyclomatic 25)",
      "no test reaches the targets",
      "hotspot: 12 commits in 180 days",
      "co-changes with 1 file(s) not linked in code",
    ]);
    assert.deepEqual(r.signals.hiddenCoupling, [{ file: "docs/x.ts", coChanges: 3 }]);
  });

  test("medium and small cases", async () => {
    const mid = scripted({
      target: { ...target, cc: 12, exported: false },
      dependents: [...Array.from({ length: 7 }, (_, i) => dep(i, "src/api")), dep(99, "test", true)],
    });
    const m = await estimateChange(mid, "r", [{ path: "src/core/a.ts", name: "f" }]);
    assert.deepEqual(m.reasons, [
      "8 dependent files (6-15)",
      "dependents in another module: src/api",
      "complex target (cyclomatic 12)",
    ]);
    assert.equal(m.size, "L");
    const few = scripted({
      target: { ...target, cc: 1, exported: false },
      dependents: [dep(1, "src/core"), dep(2, "src/core"), dep(3, "src/core"), dep(4, "test", true)],
      importers: [{ file: "src/core/b.ts", isTest: false }],
    });
    const f = await estimateChange(few, "r", [{ path: "src/core/a.ts", name: "f" }]);
    assert.deepEqual(f.reasons, ["5 dependent files (3-5)"]);
    assert.equal(f.size, "S");
    const none = scripted({ target: { ...target, cc: 1, exported: false }, dependents: [dep(4, "test", true)] });
    assert.equal((await estimateChange(none, "r", [{ path: "src/core/a.ts", name: "f" }])).score, 0);
  });

  test("traversals stop at MAX_VISITED and report truncation", async () => {
    const dependents = Array.from({ length: MAX_VISITED + 5 }, (_, i) => dep(i, "src/api"));
    const r = await impact(scripted({ target, dependents }), "r", [{ path: "src/core/a.ts", name: "f" }]);
    assert.equal(r.summary.truncated, true);
    assert.equal(r.summary.transitiveDependents, MAX_VISITED - 1);
  });
});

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

// ------------------------------------------------------------------ integration

const neo4jConfig = (() => {
  try {
    return resolveNeo4j(process.env, join(os.homedir(), ".codegraph"));
  } catch {
    return undefined;
  }
})();
const skipIntegration = neo4jConfig ? false : "Neo4j not configured (NEO4J_PASSWORD or ~/.codegraph/neo4j.env)";

const REPO_FILES: Record<string, string> = {
  "src/core/util.ts": "export function util(n: number) { if (n > 1) { return n; } return 0; }\n",
  "src/core/shape.ts": [
    "export abstract class Shape { abstract area(): number; describe() { return this.area(); } }",
    "export class Square extends Shape { area() { return 4; } }",
    "",
  ].join("\n"),
  "src/api/handler.ts": [
    'import express from "express";',
    'import { util } from "../core/util";',
    'import { Square } from "../core/shape";',
    "export function handle() { return util(1) + new Square().describe(); }",
    "",
  ].join("\n"),
  "src/web/page.ts": 'import { handle } from "../api/handler";\nexport function render() { return handle(); }\n',
  "test/handler.test.ts": 'import { handle } from "../src/api/handler";\nhandle();\n',
};

describe("Neo4j integration", { skip: skipIntegration }, () => {
  const repoId = `cg-test-${randomUUID().slice(0, 8)}`;
  let db: Db;
  let config: Config;
  let base: string;

  before(async () => {
    const fs = await import("node:fs");
    base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "cg-neo4j-")));
    const repo = join(base, "repo");
    writeFiles(repo, REPO_FILES);
    config = {
      ...resolveConfig(
        repo,
        { CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_REPO_ID: repoId },
        process.platform,
        os.homedir(),
      ),
      neo4j: neo4jConfig,
    };
    db = openDb(neo4jConfig as NonNullable<typeof neo4jConfig>);
    resetFreshness();
  });

  after(async () => {
    await db.autoCommit("MATCH (n:CodeNode {repo: $repo}) DETACH DELETE n", { repo: repoId });
    await db.autoCommit("MATCH (r:CodeRepo {id: $repo}) DETACH DELETE r", { repo: repoId });
    await db.close();
    (await import("node:fs")).rmSync(base, { recursive: true, force: true });
  });

  test("sync: first run indexes and loads, second is fresh, a change re-indexes", async () => {
    const first = await ensureFresh(config, { force: false });
    assert.equal(first.status, "reindexed");
    assert.equal(first.reason, "no previous index");
    assert.equal(first.files, 5);
    resetFreshness();
    assert.equal((await ensureFresh(config)).status, "fresh");
    assert.equal((readJson(statePathFor(config)) as { repoId: string }).repoId, repoId);
    writeFiles(config.directory, { "src/core/extra.ts": "export const extra = () => 1;\n" });
    resetFreshness();
    const third = await ensureFresh(config);
    assert.equal(third.reason, "files changed");
    assert.equal(third.files, 6);
  });

  test("find_entity: exact then substring", async () => {
    assert.deepEqual(
      (await findEntity(db, repoId, "util")).map((e) => `${e.file}:${e.qname}`),
      ["src/core/util.ts:util"],
    );
    assert.deepEqual(
      (await findEntity(db, repoId, "squ")).map((e) => e.qname),
      ["Square", "Square.area"],
    );
  });

  test("impact follows calls, overrides and imports and finds tests", async () => {
    // test -> handle -> Shape.describe -> Shape.area <-overrides- Square.area: 4 hops.
    const r = await impact(db, repoId, [{ path: "src/core/shape.ts", name: "Square.area" }], 4);
    const files = r.byFile.map((g) => g.file);
    assert.ok(files.includes("src/api/handler.ts"), "handle -> describe -> Shape.area <- Square.area");
    assert.deepEqual(r.tests, ["test/handler.test.ts"]);
    const util = await impact(db, repoId, [{ path: "src/core/util.ts", name: "util" }], 3);
    assert.deepEqual(util.summary.modules, ["src/api", "src/web"]);
    assert.deepEqual(await testsFor(db, repoId, [{ path: "src/core/util.ts" }]), ["test/handler.test.ts"]);
  });

  test("dependencies list callees, imported files and packages", async () => {
    const r = await dependencies(db, repoId, [{ path: "src/api/handler.ts", name: "handle" }], 3);
    const reached = r.byFile.flatMap((g) => g.entities.map((e) => `${g.file}:${e}`));
    assert.ok(reached.includes("src/core/util.ts:util"));
    assert.ok(
      reached.some((x) => x.startsWith("src/core/shape.ts:Square.area")),
      "describe dispatches to overrides",
    );
    assert.deepEqual(r.importsFiles, ["src/core/shape.ts", "src/core/util.ts"]);
    assert.deepEqual(r.externalPackages, ["express"]);
  });

  test("estimate_change returns signals, size and tests", async () => {
    const r = await estimateChange(db, repoId, [{ path: "src/core/util.ts", name: "util" }]);
    assert.equal(r.signals.targets, 1);
    assert.deepEqual(r.signals.crossModule, ["src/api", "src/web"]);
    assert.deepEqual(r.testsToRun, ["test/handler.test.ts"]);
    assert.ok(["S", "M", "L", "XL"].includes(r.size));
    assert.ok(r.reasons.length > 0);
  });

  test("not found targets are tool errors", async () => {
    await assert.rejects(impact(db, repoId, [{ path: "nope.ts" }]), /File not found: nope.ts/);
    await assert.rejects(impact(db, repoId, [{ path: "src/core/util.ts", name: "nope" }]), /Entity not found/);
  });

  test("cypher_read rejects writes and returns plain rows", async () => {
    await assert.rejects(cypherRead(db, "CREATE (x:CgEvil) RETURN x"), /read access mode|not allowed/i);
    const rows = await cypherRead(
      db,
      "MATCH (f:CodeNode:File {repo: $repo}) RETURN f.file AS file ORDER BY file LIMIT 2",
      {
        repo: repoId,
      },
    );
    assert.deepEqual(rows, [{ file: "src/api/handler.ts" }, { file: "src/core/extra.ts" }]);
  });

  test("MCP tools end to end (callTool)", async () => {
    resetFreshness();
    const r = await callTool(config, "impact", { path: "src/core/util.ts", name: "util" });
    assert.notEqual(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).summary.directDependents, 1);
    const e = await callTool(config, "impact", { path: "src/core/util.ts", name: "missing" });
    assert.deepEqual(e, {
      content: [{ type: "text", text: "Entity not found: missing in src/core/util.ts" }],
      isError: true,
    });
    const w = await callTool(config, "cypher_read", { query: "MATCH (n:CodeNode {repo: $repo}) DETACH DELETE n" });
    assert.equal(w.isError, true);
    const idx = await callTool(config, "index", {});
    assert.match(idx.content[0].text, /^Indexed \(forced\)/);
  });

  test("remaining tools over MCP: find_entity, dependencies, estimate_change, tests_for", async () => {
    const f = await callTool(config, "find_entity", { name: "util" });
    assert.equal(JSON.parse(f.content[0].text)[0].file, "src/core/util.ts");
    const d = await callTool(config, "dependencies", { path: "src/api/handler.ts", name: "handle", depth: 1 });
    assert.ok(JSON.parse(d.content[0].text).byFile.some((g: { file: string }) => g.file === "src/core/util.ts"));
    const e = await callTool(config, "estimate_change", { targets: [{ path: "src/core/util.ts" }] });
    assert.ok(["S", "M", "L", "XL"].includes(JSON.parse(e.content[0].text).size));
    const tf = await callTool(config, "tests_for", { path: "src/core/util.ts", name: "util" });
    assert.deepEqual(JSON.parse(tf.content[0].text), ["test/handler.test.ts"]);
  });

  test("sync reloads when the repo vanished from Neo4j or HEAD moved", async () => {
    resetFreshness();
    await ensureFresh(config);
    await db.autoCommit("MATCH (r:CodeRepo {id: $repo}) DETACH DELETE r", { repo: repoId });
    resetFreshness();
    assert.equal((await ensureFresh(config)).reason, "repo missing in Neo4j");
    execFileSync("git", ["init", "-q", config.directory]);
    execFileSync("git", ["-C", config.directory, "add", "-A"]);
    execFileSync("git", [
      "-C",
      config.directory,
      "-c",
      "user.email=t@e",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "x",
    ]);
    resetFreshness();
    assert.equal((await ensureFresh(config)).reason, "HEAD moved");
  });

  test("binary indexer mode syncs through the external binary", async (t) => {
    const home = join(tempDir(t), "home");
    const fake = installFakeBinary(home);
    const binConfig = {
      ...resolveConfig(
        config.directory,
        envFor(home, fake, { CODEGRAPH_REPO_ID: repoId }),
        process.platform,
        os.homedir(),
      ),
      neo4j: neo4jConfig,
    };
    const r = await ensureFresh(binConfig, { force: true });
    assert.equal(r.status, "reindexed");
    assert.ok((r.projection?.nodes ?? 0) > 0);
  });

  test("graph tools without Neo4j explain how to configure it", async () => {
    const r = await callTool({ ...config, neo4j: undefined }, "find_entity", { name: "x" });
    assert.match(r.content[0].text, /Neo4j is not configured/);
    const bad = await callTool(config, "estimate_change", { targets: [] });
    assert.match(bad.content[0].text, /Invalid arguments for estimate_change/);
  });

  test("the JSON index stays the source of truth for the original tools", async () => {
    const g = buildIndex(config.directory, repoId);
    const r = await callTool(config, "list_file_entities", { path: "src/core/shape.ts" });
    assert.deepEqual(
      JSON.parse(r.content[0].text).map((e: { name: string }) => e.name),
      g.nodes.filter((n) => n.type === "Class").map((n) => n.name),
    );
  });
});
