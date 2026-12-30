// Backend contract: the same end-to-end suite (sync → store → domain queries → MCP tools) runs
// against every graph store, so backends are interchangeable (Liskov) by construction.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { statePathFor } from "../src/access/index-access.ts";
import { callTool } from "../src/clients/server.ts";
import type { GraphStore } from "../src/contracts/store.ts";
import {
  cypherRead,
  dependencies,
  estimateChange,
  findEntity,
  impact,
  testsFor,
} from "../src/engines/analysis/queries.ts";
import { buildIndex } from "../src/engines/indexing/ts-indexer.ts";
import { NO_STORE_MESSAGE } from "../src/managers/codegraph-manager.ts";
import { ensureFresh, resetFreshness } from "../src/managers/sync.ts";
import { type Config, type StoreConfig, resolveConfig } from "../src/utilities/config.ts";
import { readJson, writeFiles } from "./helpers.ts";

export type Backend = {
  name: string;
  skip: string | false;
  /** Store target for a test run rooted at `base` (a fresh temp dir). */
  storeConfig: (base: string) => StoreConfig;
  /** Query listing the repo's files, in the backend's dialect, ordered, limit 2. */
  filesQuery: string;
  /** Query returning {file, entry} for every test file (isTest), ordered by file. */
  testFlagsQuery: string;
  /** Makes the store forget the repo (simulates a wiped database). */
  dropRepo: (store: GraphStore, repo: string) => Promise<void>;
  /** Removes everything the run stored for `repo`. */
  cleanup: (store: GraphStore, repo: string) => Promise<void>;
};

export const REPO_FILES: Record<string, string> = {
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

export function storeContract(b: Backend): void {
  describe(`${b.name} store contract`, { skip: b.skip }, () => {
    const repoId = `cg-test-${Math.random().toString(16).slice(2, 10)}`;
    let g: GraphStore;
    let config: Config;
    let base: string;

    before(async () => {
      base = realpathSync(mkdtempSync(join(os.tmpdir(), "cg-store-")));
      const repo = join(base, "repo");
      writeFiles(repo, REPO_FILES);
      config = {
        ...resolveConfig(repo, { CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_REPO_ID: repoId }, os.homedir()),
        store: b.storeConfig(base),
      };
      g = await openStore(config.store as StoreConfig);
      resetFreshness();
    });

    after(async () => {
      await b.cleanup(g, repoId);
      await closeStores();
      rmSync(base, { recursive: true, force: true });
    });

    test("sync: first run indexes and loads, second is fresh, a change re-indexes", async () => {
      assert.equal(await g.loadedFrom(repoId), null);
      const first = await ensureFresh(config, { force: false });
      assert.equal(first.status, "reindexed");
      assert.equal(first.reason, "no previous index");
      assert.equal(first.files, 5);
      assert.equal(await g.loadedFrom(repoId), config.directory);
      resetFreshness();
      assert.equal((await ensureFresh(config)).status, "fresh");
      assert.equal((readJson(statePathFor(config)) as { repoId: string }).repoId, repoId);
      writeFiles(config.directory, { "src/core/extra.ts": "export const extra = () => 1;\n" });
      resetFreshness();
      const third = await ensureFresh(config);
      assert.equal(third.reason, "files changed");
      assert.equal(third.files, 6);
      assert.equal((await findEntity(g, repoId, "extra"))[0]?.file, "src/core/extra.ts", "readers see the reload");
    });

    test("find_entity: exact then substring, with metrics", async () => {
      const util = await findEntity(g, repoId, "util");
      assert.deepEqual(
        util.map((e) => `${e.file}:${e.qname}:${e.start}-${e.end}:cc${e.cc}:${e.exported}:${e.module}`),
        ["src/core/util.ts:util:0-0:cc2:true:src/core"],
      );
      assert.deepEqual(
        (await findEntity(g, repoId, "squ")).map((e) => e.qname),
        ["Square", "Square.area"],
      );
      assert.deepEqual(await findEntity(g, repoId, "zzz-nothing"), []);
    });

    test("impact follows calls, overrides and imports and finds tests", async () => {
      // test -> handle -> Shape.describe -> Shape.area <-overrides- Square.area: 4 hops.
      const r = await impact(g, repoId, [{ path: "src/core/shape.ts", name: "Square.area" }], 4);
      const files = r.byFile.map((x) => x.file);
      assert.ok(files.includes("src/api/handler.ts"), "handle -> describe -> Shape.area <- Square.area");
      assert.deepEqual(r.tests, ["test/handler.test.ts"]);
      const util = await impact(g, repoId, [{ path: "src/core/util.ts", name: "util" }], 3);
      assert.deepEqual(util.summary.modules, ["src/api", "src/web"]);
      assert.deepEqual((await testsFor(g, repoId, [{ path: "src/core/util.ts" }])).tests, ["test/handler.test.ts"]);
    });

    test("test lists hold runnable entries: a helper expands to the entries importing it", async () => {
      const files = {
        "test/helpers.ts": 'import { util } from "../src/core/util";\nexport const h = () => util(1);\n',
        "test/uses-helper.test.ts": 'import { h } from "./helpers";\nh();\n',
      };
      writeFiles(config.directory, files);
      resetFreshness();
      await ensureFresh(config);
      const flags = await cypherRead(g, repoId, b.testFlagsQuery);
      assert.deepEqual(flags, [
        { file: "test/handler.test.ts", entry: true },
        { file: "test/helpers.ts", entry: false },
        { file: "test/uses-helper.test.ts", entry: true },
      ]);
      const expected = ["test/handler.test.ts", "test/uses-helper.test.ts"];
      assert.deepEqual((await testsFor(g, repoId, [{ path: "src/core/util.ts" }])).tests, expected);
      assert.deepEqual((await testsFor(g, repoId, [{ path: "test/helpers.ts" }])).tests, ["test/uses-helper.test.ts"]);
      for (const f of Object.keys(files)) rmSync(join(config.directory, f));
      resetFreshness();
      await ensureFresh(config);
    });

    test("a test 8 calls away is found; impact says dependents go past depth", async () => {
      const files: Record<string, string> = { "src/deep/c0.ts": "export function c0() { return 0; }\n" };
      for (let i = 1; i < 8; i++) {
        files[`src/deep/c${i}.ts`] =
          `import { c${i - 1} } from "./c${i - 1}";\nexport const c${i} = () => c${i - 1}();\n`;
      }
      files["test/deep.test.ts"] = 'import { c7 } from "../src/deep/c7";\nc7();\n';
      writeFiles(config.directory, files);
      resetFreshness();
      await ensureFresh(config);
      const target = [{ path: "src/deep/c0.ts", name: "c0" }];
      assert.deepEqual(await testsFor(g, repoId, target), { tests: ["test/deep.test.ts"], total: 1, truncated: false });
      const r = await impact(g, repoId, target, 3);
      assert.deepEqual([r.summary.depthLimited, r.summary.transitiveDependents], [true, 3]);
      for (const f of Object.keys(files)) rmSync(join(config.directory, f));
      resetFreshness();
      await ensureFresh(config);
    });

    test("test lists keep a helper no runnable test imports (setup file, conftest.py)", async () => {
      const files = { "test/setup.ts": 'import { util } from "../src/core/util";\nutil(0);\n' };
      writeFiles(config.directory, files);
      resetFreshness();
      await ensureFresh(config);
      // setup.ts calls util itself; handler.test.ts is one call further out.
      const expected = ["test/setup.ts", "test/handler.test.ts"];
      assert.deepEqual((await testsFor(g, repoId, [{ path: "src/core/util.ts" }])).tests, expected);
      for (const f of Object.keys(files)) rmSync(join(config.directory, f));
      resetFreshness();
      await ensureFresh(config);
    });

    test("MAY_CALL: possible callers in the store, impact, estimate_change and the tools", async () => {
      const files = {
        "src/core/gate.ts": "export class Gate { acquire() { return 1; } }\n",
        "src/api/job.js": "export function job(gate) {\n  gate.acquire();\n}\n",
        "test/job.test.js": "export function check(gate) { gate.acquire(); }\n",
      };
      writeFiles(config.directory, files);
      resetFreshness();
      await ensureFresh(config);
      const [acquire] = await g.entitiesNamed(repoId, "src/core/gate.ts", "Gate.acquire");
      const rows = await g.possibleCallers(repoId, [acquire.id], 10);
      assert.deepEqual(
        rows.map(({ id: _id, ...r }) => r),
        [
          ["src/api/job.js", "job", false, 1],
          ["test/job.test.js", "check", true, 0],
        ].map(([file, qname, isTest, line]) => ({
          file,
          qname,
          isTest,
          line,
          targetId: acquire.id,
          targetFile: "src/core/gate.ts",
          targetQname: "Gate.acquire",
          candidates: 1,
        })),
      );
      assert.equal((await g.possibleCallers(repoId, [acquire.id], 1)).length, 1);
      assert.deepEqual(await g.possibleCallers(repoId, [], 10), []);
      assert.deepEqual(await g.neighbors(repoId, [acquire.id], "in", 10), [], "traversals ignore MAY_CALL");
      const target = { path: "src/core/gate.ts", name: "Gate.acquire" };
      const r = JSON.parse((await callTool(config, "impact", target)).content[0].text);
      assert.equal(r.summary.transitiveDependents, 0);
      assert.deepEqual(r.tests, []);
      assert.deepEqual(r.possibleCallers.items[0], {
        file: "src/api/job.js",
        qname: "job",
        line: 1,
        calls: ["Gate.acquire"],
        candidates: 1,
      });
      const e = await callTool(config, "estimate_change", { targets: [target] });
      assert.equal(JSON.parse(e.content[0].text).signals.possibleCallers, 2);
      const q =
        "MATCH (:CodeNode)-[r:MAY_CALL]->(n:CodeNode) WHERE n.repo = $repo RETURN r.count AS c, r.candidates AS n";
      assert.deepEqual(await cypherRead(g, repoId, q), [
        { c: 1, n: 1 },
        { c: 1, n: 1 },
      ]);
      const rel = await callTool(config, "list_entity_relationships", { path: "src/core/gate.ts", name: "acquire" });
      assert.deepEqual(
        JSON.parse(rel.content[0].text).map((x: { type: string }) => x.type),
        ["MayCall", "MayCall"],
      );
      for (const f of Object.keys(files)) rmSync(join(config.directory, f));
      resetFreshness();
      await ensureFresh(config);
    });

    test("methods excluded from inference: their mark, and impact on a method, class or file", async () => {
      const many = Array.from({ length: 9 }, (_, i) => `export class M${i} { launch() {} }\n`).join("");
      const files = {
        "src/core/cache.ts": "export class Cache { get() { return 1; } put() { return 2; } }\n",
        "src/core/many.ts": many,
        "src/api/job.js": "export function job(x) { x.get(); x.launch(); }\n",
      };
      writeFiles(config.directory, files);
      resetFreshness();
      await ensureFresh(config);
      const [get] = await g.entitiesNamed(repoId, "src/core/cache.ts", "Cache.get");
      const [put] = await g.entitiesNamed(repoId, "src/core/cache.ts", "Cache.put");
      const [cache] = await g.entitiesNamed(repoId, "src/core/cache.ts", "Cache");
      assert.equal(get.inference, "common-name");
      assert.equal(put.inference ?? null, null);
      const excluded = { name: "Cache.get", file: "src/core/cache.ts", reason: "common-name" };
      for (const ids of [[get.id], [cache.id], [get.id, cache.id]]) {
        assert.deepEqual(await g.excludedFromInference(repoId, ids), [excluded]);
      }
      assert.deepEqual(await g.excludedFromInference(repoId, [put.id]), []);
      assert.deepEqual(await g.excludedFromInference(repoId, []), []);
      const call = async (path: string, name?: string) =>
        JSON.parse((await callTool(config, "impact", { path, name })).content[0].text).possibleCallers;
      const listed = { total: 1, truncated: false, items: [excluded] };
      assert.deepEqual((await call("src/core/cache.ts", "Cache.get")).excluded, listed);
      assert.deepEqual((await call("src/core/cache.ts", "Cache")).excluded, listed);
      assert.deepEqual((await call("src/core/cache.ts")).excluded, listed);
      assert.equal("excluded" in (await call("src/core/cache.ts", "Cache.put")), false);
      const launch = (await call("src/core/many.ts", "M3.launch")).excluded;
      assert.deepEqual(launch.items, [{ name: "M3.launch", file: "src/core/many.ts", reason: "many-candidates" }]);
      for (const f of Object.keys(files)) rmSync(join(config.directory, f));
      resetFreshness();
      await ensureFresh(config);
    });

    test("dependencies list callees, imported files and packages", async () => {
      const r = await dependencies(g, repoId, [{ path: "src/api/handler.ts", name: "handle" }], 3);
      const reached = r.byFile.flatMap((x) => x.entities.map((e) => `${x.file}:${e}`));
      assert.ok(reached.includes("src/core/util.ts:util"));
      assert.ok(
        reached.some((x) => x.startsWith("src/core/shape.ts:Square.area")),
        "describe dispatches to overrides",
      );
      assert.deepEqual(r.importsFiles, ["src/core/shape.ts", "src/core/util.ts"]);
      assert.deepEqual(r.externalPackages, ["express"]);
    });

    test("estimate_change returns signals, size and tests", async () => {
      const r = await estimateChange(g, repoId, [{ path: "src/core/util.ts", name: "util" }]);
      assert.equal(r.signals.targets, 1);
      assert.equal(r.signals.exportedTargets, 1);
      assert.deepEqual(r.signals.crossModule, ["src/api", "src/web"]);
      assert.deepEqual(r.testsToRun, ["test/handler.test.ts"]);
      // handler.ts, page.ts and the test file depend on util: +1; two other modules: +2; exported: +1.
      assert.deepEqual(
        [r.size, ...r.reasons],
        [
          "L",
          "3 dependent files (3-5)",
          "dependents in 2 other modules: src/api, src/web",
          "exported API used across modules",
        ],
      );
    });

    test("store reads: history, co-changes and empty inputs", async () => {
      assert.deepEqual(await g.fileHistory(repoId, ["src/core/util.ts"]), { commits: 0, churn: 0 });
      assert.deepEqual(await g.coChanges(repoId, ["src/core/util.ts"], 5), []);
      assert.deepEqual(await g.idsInFiles(repoId, []), []);
      assert.deepEqual(await g.neighbors(repoId, [], "in", 10), []);
      assert.deepEqual(await g.fileNode(repoId, "nope.ts"), []);
    });

    test("entitiesIn: the entities of the files, without file or folder nodes, in a stable order", async () => {
      const rows = await g.entitiesIn(repoId, ["src/core/util.ts", "src/core/shape.ts"]);
      assert.deepEqual(
        rows.map((e) => `${e.file}:${e.start}:${e.qname}:${e.exported ?? false}`),
        [
          "src/core/shape.ts:0:Shape:true",
          "src/core/shape.ts:0:Shape.area:false",
          "src/core/shape.ts:0:Shape.describe:false",
          "src/core/shape.ts:1:Square:true",
          "src/core/shape.ts:1:Square.area:false",
          "src/core/util.ts:0:util:true",
        ],
      );
      assert.equal(rows.at(-1)?.cc, 2);
      assert.deepEqual(await g.entitiesIn(repoId, ["src/core", "nope.ts"]), []);
      assert.deepEqual(await g.entitiesIn(repoId, []), []);
      assert.deepEqual(await g.entitiesIn(`${repoId}-other`, ["src/core/util.ts"]), []);
      const whole = await estimateChange(g, repoId, [{ path: "src/core/util.ts" }]);
      assert.deepEqual([whole.signals.maxCyclomatic, whole.signals.exportedTargets], [2, 1]);
    });

    test("not found targets are tool errors", async () => {
      await assert.rejects(impact(g, repoId, [{ path: "nope.ts" }]), /File not found: nope.ts/);
      await assert.rejects(impact(g, repoId, [{ path: "src/core/util.ts", name: "nope" }]), /Entity not found/);
    });

    test("cypher_read rejects writes and unsafe clauses, returns plain rows", async () => {
      await assert.rejects(cypherRead(g, repoId, "MATCH (n:CodeNode) DETACH DELETE n"), /does not allow DETACH/);
      await assert.rejects(cypherRead(g, repoId, "LOAD CSV FROM 'file:///etc/passwd' AS l RETURN l"), /LOAD/);
      await assert.rejects(cypherRead(g, repoId, "WITH '//' AS x LOAD FROM '/etc/hostname' RETURN *"), /LOAD/);
      assert.deepEqual(await cypherRead(g, repoId, "RETURN count(*) AS n, sum(1) AS s"), [{ n: 1, s: 1 }]);
      assert.deepEqual(await cypherRead(g, repoId, b.filesQuery), [
        { file: "src/api/handler.ts" },
        { file: "src/core/extra.ts" },
      ]);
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
      const w = await callTool(config, "cypher_read", { query: "MATCH (n:CodeNode) DETACH DELETE n" });
      assert.equal(w.isError, true);
      const unsafe = await callTool(config, "cypher_read", { query: "CALL dbms.components()" });
      assert.deepEqual(unsafe, {
        content: [{ type: "text", text: "cypher_read does not allow CALL dbms.components" }],
        isError: true,
      });
      const ok = await callTool(config, "cypher_read", { query: b.filesQuery });
      assert.equal(JSON.parse(ok.content[0].text).length, 2);
      const idx = await callTool(config, "index", {});
      assert.match(idx.content[0].text, /^Indexed \(forced\) in \d+ms: files=6 entities=\d+\nGraph store: nodes=\d+ /);
    });

    test("remaining tools over MCP: find_entity, dependencies, estimate_change, tests_for", async () => {
      const f = await callTool(config, "find_entity", { name: "util" });
      assert.equal(JSON.parse(f.content[0].text)[0].file, "src/core/util.ts");
      const d = await callTool(config, "dependencies", { path: "src/api/handler.ts", name: "handle", depth: 1 });
      assert.ok(JSON.parse(d.content[0].text).byFile.some((x: { file: string }) => x.file === "src/core/util.ts"));
      const e = await callTool(config, "estimate_change", { targets: [{ path: "src/core/util.ts" }] });
      assert.ok(["S", "M", "L", "XL"].includes(JSON.parse(e.content[0].text).size));
      const tf = await callTool(config, "tests_for", { path: "src/core/util.ts", name: "util" });
      assert.deepEqual(JSON.parse(tf.content[0].text), { tests: ["test/handler.test.ts"], total: 1, truncated: false });
    });

    test("sync reloads when the repo vanished from the store or HEAD moved", async () => {
      resetFreshness();
      await ensureFresh(config);
      await b.dropRepo(g, repoId);
      resetFreshness();
      assert.equal((await ensureFresh(config)).reason, "repo missing in graph store");
      // Another checkout with the same repo id takes the slot; this one reloads on its next check.
      const other = join(base, "other");
      writeFiles(other, { "x.ts": "export const x = 1;\n" });
      await ensureFresh({ ...config, directory: other }, { force: true });
      resetFreshness();
      assert.equal((await ensureFresh(config)).reason, "repo id loaded from another directory");
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", config.directory, "-c", "user.email=t@e", "-c", "user.name=t", ...args], {
          stdio: "ignore",
        });
      git("init", "-q");
      git("add", "-A");
      git("commit", "-q", "-m", "x");
      resetFreshness();
      assert.equal((await ensureFresh(config)).reason, "HEAD moved");
    });

    test("graph tools without a store explain how to configure one", async () => {
      const r = await callTool({ ...config, store: undefined }, "find_entity", { name: "x" });
      assert.equal(r.content[0].text, `Error: ${NO_STORE_MESSAGE}`);
      const bad = await callTool(config, "estimate_change", { targets: [] });
      assert.match(bad.content[0].text, /Invalid arguments for estimate_change/);
    });

    test("the JSON index stays the source of truth for the original tools", async () => {
      const graph = buildIndex(config.directory, repoId);
      const r = await callTool(config, "list_file_entities", { path: "src/core/shape.ts" });
      assert.deepEqual(
        JSON.parse(r.content[0].text).map((e: { name: string }) => e.name),
        graph.nodes.filter((n) => n.type === "Class").map((n) => n.name),
      );
    });
  });
}
