// diff_vs_base tool: base resolution, the diff of a feature branch plus uncommitted work, notes,
// error pass-through and logging, on real throwaway git repos with the builtin indexer.
import assert from "node:assert/strict";
import { chmodSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { type ServerDeps, callTool } from "../src/clients/server.ts";
import { diffVsBase } from "../src/managers/diff-tool.ts";
import { resetFreshness } from "../src/managers/sync.ts";
import { type Config, resolveConfig } from "../src/utilities/config.ts";
import type { LogFields, LogLevel, Logger } from "../src/utilities/logger.ts";
import { gitRepo, tempDir, writeFiles } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];
type Rec = { level: string; event: string; fields: LogFields };

const FILES: Record<string, string> = {
  "src/a.ts": "export function a() { return 1; }\n",
  "src/old.ts": "import { a } from './a';\nexport function old() { return a(); }\n",
  "src/user.ts": "import { old } from './old';\nexport function user() { return old(); }\n",
  "tests/a.test.ts": "import { a } from '../src/a';\nexport function t() { return a(); }\n",
  "README.md": "# x\n",
};

function setup(t: T, backend: "ladybug" | "none" = "ladybug", extra: Record<string, string> = {}) {
  const repo = gitRepo(t, FILES);
  const home = tempDir(t, "codegraph-home-");
  const config: Config = resolveConfig(
    repo.root,
    { CODEGRAPH_HOME: home, CODEGRAPH_BACKEND: backend, CODEGRAPH_INDEXER: "builtin", ...extra },
    os.homedir(),
  );
  const records: Rec[] = [];
  const logger: Logger = {
    level: "debug" as LogLevel,
    event: (level, event, fields = {}) => records.push({ level, event, fields }),
    close() {},
  };
  const deps: ServerDeps = { store: (c) => openStore(c, logger), logger };
  t.after(() => closeStores());
  resetFreshness();
  return { repo, config, deps, records };
}

/** feature branch: adds src/c.ts (uses a), removes src/old.ts, edits src/a.ts. */
function branchOff(repo: ReturnType<typeof gitRepo>) {
  repo.git("checkout", "-q", "-b", "feature");
  writeFiles(repo.root, {
    "src/c.ts": "import { a } from './a';\nexport function c() { return a() + 1; }\n",
    "src/a.ts": "export function a() { return 1; }\nexport function a2() { return 2; }\n",
  });
  rmSync(join(repo.root, "src/old.ts"));
  repo.commit("feature");
}

describe("diffVsBase", () => {
  test("feature branch against main: files, entities, broken dependents, tests, notes, log", async (t) => {
    const { repo, config, deps, records } = setup(t);
    branchOff(repo);
    const r = await diffVsBase(config, {}, deps);
    assert.equal(r.base.ref, "main");
    assert.equal(r.base.source, "default");
    assert.equal(r.base.sha, repo.git("rev-parse", "main").trim());
    assert.equal(r.base.refSha, r.base.sha);
    assert.deepEqual(r.head, { sha: repo.git("rev-parse", "HEAD").trim(), dirty: false });
    assert.deepEqual(r.files.added.items, ["src/c.ts"]);
    assert.deepEqual(r.files.removed.items, ["src/old.ts"]);
    assert.deepEqual(r.files.modified.items, ["src/a.ts"]);
    assert.ok(r.entities.added.items.some((e) => e.qname === "c"));
    assert.ok(r.entities.added.items.some((e) => e.qname === "a2"));
    assert.ok(r.entities.removed.items.some((e) => e.qname === "old"));
    assert.ok(r.brokenDependents.items.some((b) => b.removed.qname === "old"));
    assert.deepEqual(r.testsToRun, ["tests/a.test.ts"]);
    assert.equal(r.truncated, false);
    assert.deepEqual(r.notes, [
      "testsToRun lists whole test files reaching the changed files; it over-reports.",
      "brokenDependents over-reports: an entity moved to another file still counts as removed; only dependents in files unchanged by the branch are listed.",
    ]);
    assert.ok(!JSON.stringify(r).includes("return a()"), "no source code in the output");
    const ev = records.find((x) => x.event === "diff");
    assert.equal(ev?.level, "info");
    assert.equal(ev?.fields.baseCached, false);
    assert.equal(ev?.fields.dirty, false);
    assert.equal(ev?.fields.onBase, false);
    assert.ok(records.some((x) => x.event === "index.build" && x.fields.base === true));
  });

  test("added and modified test files are in testsToRun, even without impact and with capped targets", async (t) => {
    const { repo, config, deps } = setup(t);
    writeFiles(repo.root, { "tests/old.test.ts": "export const o = 1;\n" });
    repo.commit("old test");
    repo.git("checkout", "-q", "-b", "tests2");
    writeFiles(repo.root, {
      "tests/new.test.ts": "export const n = 1;\n",
      "tests/old.test.ts": "export const o = 2;\n",
      "src/a.ts": "export function a() { return 5; }\n",
    });
    repo.commit("tests");
    const r = await diffVsBase(config, {}, deps);
    // Changed tests first, then the ones reaching the change, closest first.
    assert.deepEqual(r.testsToRun, ["tests/new.test.ts", "tests/old.test.ts", "tests/a.test.ts"]);

    // 52 changed files: z-named tests sort after the cap, yet are still included.
    repo.git("checkout", "-q", "-b", "wide2");
    const files: Record<string, string> = { "tests/zz.test.ts": "export const z = 1;\n" };
    for (let i = 0; i < 51; i++) files[`src/w${String(i).padStart(2, "0")}.ts`] = `export const w${i} = ${i};\n`;
    writeFiles(repo.root, files);
    repo.commit("wide");
    resetFreshness();
    const w = await diffVsBase(config, { base: "main" }, deps);
    assert.ok(w.notes.some((n) => n.startsWith("testsToRun is computed from the first 50 of ")));
    assert.ok(w.testsToRun?.includes("tests/zz.test.ts"));
    assert.ok(w.testsToRun?.includes("tests/new.test.ts"));
    assert.deepEqual(w.testsToRun, ["tests/new.test.ts", "tests/old.test.ts", "tests/zz.test.ts", "tests/a.test.ts"]);
    assert.equal(w.testsTruncated, true, "targets were capped");
  });

  test("an entity edited in place is reported as modified", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("checkout", "-q", "-b", "edit");
    writeFiles(repo.root, {
      "src/a.ts": "export function a(x = 0) { return 1; }\n",
      "src/user.ts": "import { old } from './old';\nexport function user() { return old() + 1; }\n",
    });
    const r = await callTool(config, "diff_vs_base", {}, deps);
    const d = JSON.parse(r.content[0].text);
    assert.deepEqual(d.entities.modified.items, [
      { file: "src/a.ts", kind: "Function", qname: "a", line: 0, change: "signature" },
      { file: "src/user.ts", kind: "Function", qname: "user", line: 1, change: "body" },
    ]);
    assert.equal(d.entities.added.total + d.entities.removed.total, 0);
    assert.ok(!r.content[0].text.includes("Hash"), "hashes are not part of the output");
    const rows = await callTool(config, "cypher_read", { query: "MATCH (n:CodeNode) RETURN n.*" }, deps);
    assert.notEqual(rows.isError, true);
    assert.ok(!/sigHash|bodyHash/.test(rows.content[0].text), "hashes are not in the graph store");
  });

  test("brokenDependents skips dependents in modified files", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("checkout", "-q", "-b", "fix");
    writeFiles(repo.root, { "src/user.ts": "export function user() { return 3; }\n" });
    rmSync(join(repo.root, "src/old.ts"));
    repo.commit("fix");
    const r = await diffVsBase(config, {}, deps);
    assert.deepEqual(r.brokenDependents.items, []);
    assert.ok(!r.notes.some((n) => n.startsWith("brokenDependents")));
  });

  test("outsideGraph counts committed changes the graph does not cover, and notes it", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("checkout", "-q", "-b", "docs");
    writeFiles(repo.root, { "README.md": "# y\n", "src/a.ts": "export function a() { return 2; }\n" });
    repo.commit("md and ts");
    const r = await diffVsBase(config, {}, deps);
    assert.equal(r.files.outsideGraph, 1);
    assert.ok(r.notes.some((n) => n.startsWith("files.outsideGraph: 1 ")));
    assert.equal(r.truncated, false);
  });

  test("outsideGraph ignores uncommitted work", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("checkout", "-q", "-b", "wip");
    writeFiles(repo.root, { "README.md": "# y\n", "notes.txt": "n\n" });
    const r = await diffVsBase(config, {}, deps);
    assert.equal(r.files.outsideGraph, 0);
    assert.ok(!r.notes.some((n) => n.startsWith("files.outsideGraph")));
  });

  test("outsideGraph: added, removed, changed, mode, symlinks and submodules count once each", async (t) => {
    const { repo, config, deps } = setup(t);
    writeFiles(repo.root, { "gone.md": "g\n", "run.sh": "echo\n", "gone.ts": "export const gone = 1;\n" });
    symlinkSync("gone.md", join(repo.root, "link"));
    repo.commit("base files");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    repo.git("commit", "-q", "-m", "submodule");
    repo.git("checkout", "-q", "-b", "mixed");
    rmSync(join(repo.root, "gone.md"));
    rmSync(join(repo.root, "gone.ts")); // covered by the base graph
    rmSync(join(repo.root, "link"));
    symlinkSync("README.md", join(repo.root, "link"));
    chmodSync(join(repo.root, "run.sh"), 0o755);
    writeFiles(repo.root, { "new.json": "{}\n", "src/new.ts": "export const n = 1;\n" });
    repo.git("add", "-A", "--", "gone.md", "gone.ts", "link", "run.sh", "new.json", "src/new.ts");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},sub`);
    repo.git("commit", "-q", "-m", "mixed");
    const r = await diffVsBase(config, {}, deps);
    assert.equal(r.files.outsideGraph, 5, "gone.md, link, run.sh, new.json, sub");
  });

  test("outsideGraph counts only the indexed subfolder", async (t) => {
    const s = setup(t);
    writeFiles(s.repo.root, { "pkg/x.ts": "export const x = 1;\n", "pkg/x.md": "x\n" });
    s.repo.commit("pkg");
    s.repo.git("checkout", "-q", "-b", "sub");
    writeFiles(s.repo.root, { "README.md": "# y\n", "pkg/x.md": "y\n", "pkg/y.txt": "y\n" });
    s.repo.commit("docs");
    const env = { CODEGRAPH_HOME: s.config.homeDir, CODEGRAPH_BACKEND: "none" };
    const config = resolveConfig(join(s.repo.root, "pkg"), env, os.homedir());
    assert.equal((await diffVsBase(config, {}, s.deps)).files.outsideGraph, 2);
  });

  test("outsideGraph is left out, with a note, when a tree cannot be listed", async (t) => {
    const { repo, config, deps } = setup(t);
    branchOff(repo);
    await diffVsBase(config, {}, deps); // caches the base index
    const tree = repo.git("rev-parse", "main^{tree}").trim();
    rmSync(join(repo.root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    resetFreshness();
    const r = await diffVsBase(config, {}, deps);
    assert.equal("outsideGraph" in r.files, false);
    assert.ok(r.notes.some((n) => n.startsWith("files.outsideGraph is not available")));
  });

  test("on the base branch: only uncommitted work, with a note; dirty reflects the work tree", async (t) => {
    const { repo, config, deps } = setup(t);
    const clean = await diffVsBase(config, {}, deps);
    assert.equal(clean.head.dirty, false);
    assert.equal(clean.base.sha, clean.head.sha);
    assert.deepEqual(clean.files.added.items, []);
    assert.deepEqual(clean.testsToRun, []);
    assert.match(clean.notes[0], /^HEAD is the merge-base with 'main'/);

    writeFiles(repo.root, {
      "src/new.ts": "import { a } from './a';\nexport function fresh() { return a(); }\n",
      "src/a.ts": "export function a() { return 2; }\n",
    });
    resetFreshness();
    const dirty = await diffVsBase(config, {}, deps);
    assert.equal(dirty.head.dirty, true);
    assert.deepEqual(dirty.files.added.items, ["src/new.ts"]);
    assert.deepEqual(dirty.files.modified.items, ["src/a.ts"]);
    assert.deepEqual(dirty.testsToRun, ["tests/a.test.ts"]);
  });

  test("explicit base and CODEGRAPH_BASE_BRANCH; the ref is echoed as given", async (t) => {
    const { repo, config, deps } = setup(t, "ladybug", { CODEGRAPH_BASE_BRANCH: "release" });
    repo.git("branch", "release");
    repo.git("tag", "v1");
    branchOff(repo);
    const env = await diffVsBase(config, {}, deps);
    assert.deepEqual([env.base.ref, env.base.source], ["release", "env"]);
    resetFreshness();
    const arg = await diffVsBase(config, { base: "v1" }, deps);
    assert.deepEqual([arg.base.ref, arg.base.source], ["v1", "arg"]);
    assert.deepEqual(arg.files, env.files);
  });

  test("backend none: no testsToRun, with a note", async (t) => {
    const { repo, config, deps } = setup(t, "none");
    branchOff(repo);
    const r = await diffVsBase(config, {}, deps);
    assert.equal("testsToRun" in r, false);
    assert.equal("testsTotal" in r || "testsTruncated" in r, false);
    assert.equal(r.notes[0], "Graph store disabled (CODEGRAPH_BACKEND=none): testsToRun is not available.");
    assert.match(r.notes[1], /^brokenDependents over-reports/);
    assert.deepEqual(r.files.added.items, ["src/c.ts"]);
  });

  test("two calls give byte-identical output (second uses the cached base index)", async (t) => {
    const { repo, config, deps, records } = setup(t);
    branchOff(repo);
    const one = JSON.stringify(await diffVsBase(config, {}, deps));
    resetFreshness();
    const two = JSON.stringify(await diffVsBase(config, {}, deps));
    assert.equal(one, two);
    assert.deepEqual(
      records.filter((x) => x.event === "diff").map((x) => x.fields.baseCached),
      [false, true],
    );
  });

  test("maxItems caps the lists and says so", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("checkout", "-q", "-b", "many");
    writeFiles(repo.root, {
      "src/n1.ts": "export const n1 = 1;\n",
      "src/n2.ts": "export const n2 = 1;\n",
      "src/n3.ts": "export const n3 = 1;\n",
    });
    repo.commit("many");
    const r = await diffVsBase(config, { maxItems: 1 }, deps);
    assert.equal(r.files.added.items.length, 1);
    assert.equal(r.files.added.total, 3);
    assert.equal(r.truncated, true);
    assert.ok(r.notes.some((n) => n.startsWith("Some lists are capped")));
  });

  test("more than 50 changed files: testsToRun is computed for the first 50 and flagged", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("checkout", "-q", "-b", "wide");
    const files: Record<string, string> = {};
    for (let i = 0; i < 52; i++) files[`src/w${String(i).padStart(2, "0")}.ts`] = `export const w${i} = ${i};\n`;
    writeFiles(repo.root, files);
    repo.commit("wide");
    const r = await diffVsBase(config, { maxItems: 100 }, deps);
    assert.equal(r.files.added.total, 52);
    assert.equal(r.truncated, true);
    assert.ok(r.notes.some((n) => n.startsWith("Some lists are capped")));
    assert.ok(r.notes.some((n) => n.startsWith("testsToRun is computed from the first 50 of 52")));
  });

  const importing = (names: string[]) =>
    Object.fromEntries(names.map((n) => [n, "import { a } from '../src/a';\nexport const x = a();\n"]));
  const numbered = (n: number) => Array.from({ length: n }, (_, i) => `tests/n${String(i).padStart(3, "0")}.test.ts`);

  /** `count` tests on main that import src/a.ts (plus tests/a.test.ts), then a branch editing src/a.ts. */
  function manyTests(t: T, count: number) {
    const s = setup(t);
    writeFiles(s.repo.root, importing(numbered(count - 1)));
    s.repo.commit("many tests");
    s.repo.git("checkout", "-q", "-b", "edit");
    writeFiles(s.repo.root, { "src/a.ts": "export function a() { return 9; }\n" });
    s.repo.commit("edit");
    return s;
  }

  test("75 tests reaching a change are all listed by the four tools", async (t) => {
    const { config, deps } = manyTests(t, 75);
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await callTool(config, name, args, deps)).content[0].text);
    const d = await call("diff_vs_base", {});
    assert.deepEqual([d.testsToRun.length, d.testsTotal, d.testsTruncated, d.truncated], [75, 75, false, false]);
    const i = await call("impact", { path: "src/a.ts" });
    assert.deepEqual([i.tests.length, i.testsTotal, i.testsTruncated], [75, 75, false]);
    const e = await call("estimate_change", { targets: [{ path: "src/a.ts" }] });
    assert.deepEqual([e.testsToRun.length, e.testsTotal, e.testsTruncated], [75, 75, false]);
    const f = await call("tests_for", { path: "src/a.ts" });
    assert.deepEqual([f.tests.length, f.total, f.truncated], [75, 75, false]);
  });

  test("201 tests: 200 are listed, with the total, the cut mark and the note", async (t) => {
    const { config, deps, records } = manyTests(t, 201);
    const r = await diffVsBase(config, {}, deps);
    assert.deepEqual([r.testsToRun?.length, r.testsTotal, r.testsTruncated, r.truncated], [200, 201, true, true]);
    assert.ok(r.notes.some((n) => n.startsWith("Some lists are capped")));
    assert.equal(records.find((x) => x.event === "diff")?.fields.truncated, true);
  });

  test("changed tests are always in testsToRun, even past the cap", async (t) => {
    const { repo, config, deps } = manyTests(t, 200);
    // Sorts after every other test, and only imports nothing that changed.
    writeFiles(repo.root, { "tests/zz.test.ts": "export const z = 1;\n" });
    const one = await diffVsBase(config, {}, deps);
    assert.equal(one.testsToRun?.[0], "tests/zz.test.ts", "changed tests come first");
    assert.deepEqual([one.testsToRun?.length, one.testsTotal, one.testsTruncated], [200, 201, true]);
    const changed = numbered(201).map((n) => n.replace("/n", "/y"));
    writeFiles(repo.root, importing(changed));
    resetFreshness();
    const all = await diffVsBase(config, {}, deps);
    assert.deepEqual(all.testsToRun, [...changed, "tests/zz.test.ts"]);
    assert.equal(all.testsTruncated, true);
    assert.equal(all.truncated, true);
  });

  test("testsToRun does not depend on maxItems", async (t) => {
    const { repo, config, deps } = setup(t);
    writeFiles(repo.root, { "src/0.ts": "export const zero = 0;\n" });
    repo.commit("zero");
    repo.git("checkout", "-q", "-b", "tests");
    writeFiles(repo.root, {
      "src/0.ts": "export const zero = 1;\n",
      "src/a.ts": "export function a() { return 3; }\n",
    });
    repo.commit("edit");
    const r = await diffVsBase(config, { maxItems: 1 }, deps);
    assert.deepEqual(r.files.modified.items, ["src/0.ts"]);
    assert.deepEqual(r.testsToRun, ["tests/a.test.ts"]);
    assert.ok(!("changedFiles" in r));
  });

  test("a file added within the freshness window shows up in the next call", async (t) => {
    const { repo, config, deps } = setup(t);
    assert.deepEqual((await diffVsBase(config, {}, deps)).files.added.items, []);
    writeFiles(repo.root, { "src/late.ts": "export const late = 1;\n" });
    const r = await diffVsBase(config, {}, deps);
    assert.deepEqual(r.files.added.items, ["src/late.ts"]);
    assert.equal(r.head.dirty, true);
  });

  test("a throwing logger does not change the output", async (t) => {
    const { repo, config, deps } = setup(t);
    branchOff(repo);
    const expected = JSON.stringify(await diffVsBase(config, {}, deps));
    const throwing: Logger = {
      level: "debug",
      event: () => {
        throw new Error("log sink down");
      },
      close() {},
    };
    resetFreshness();
    const mute: ServerDeps = { store: (c) => openStore(c, throwing), logger: throwing };
    assert.equal(JSON.stringify(await diffVsBase(config, {}, mute)), expected);
    const r = await callTool(config, "diff_vs_base", {}, mute);
    assert.notEqual(r.isError, true);
    assert.deepEqual(JSON.parse(r.content[0].text), JSON.parse(expected));
  });
});

describe("diff_vs_base tool", () => {
  const call = async (config: Config, deps: ServerDeps, args: unknown) => {
    resetFreshness();
    return callTool(config, "diff_vs_base", args, deps);
  };

  test("returns JSON and logs tool.result", async (t) => {
    const { repo, config, deps, records } = setup(t);
    branchOff(repo);
    const r = await call(config, deps, { maxItems: 10 });
    assert.notEqual(r.isError, true);
    assert.deepEqual(JSON.parse(r.content[0].text).files.added.items, ["src/c.ts"]);
    const res = records.find((x) => x.event === "tool.result");
    assert.equal(res?.fields.tool, "diff_vs_base");
    assert.equal(res?.fields.ok, true);
  });

  test("logs an exact event sequence: the base index is built, then cached", async (t) => {
    const { repo, config, deps, records } = setup(t);
    branchOff(repo);
    const sha = repo.git("rev-parse", "main").trim();
    const summary = () => records.map((x) => [x.level, x.event]);
    const fieldsOf = (event: string) => records.find((x) => x.event === event)?.fields ?? {};
    const diffFields = ["baseCached", "baseMs", "dirty", "onBase", "truncated", "ms"];

    await call(config, deps, {});
    assert.deepEqual(summary(), [
      ["debug", "tool.call"],
      ["info", "index.build"],
      ["info", "store.open"],
      ["info", "store.reload"],
      ["info", "sync"],
      ["info", "index.build"],
      ["info", "diff"],
      ["info", "tool.result"],
    ]);
    assert.deepEqual(
      records.filter((x) => x.event === "index.build").map((x) => x.fields.base),
      [undefined, true],
    );
    assert.deepEqual(Object.keys(fieldsOf("diff")), diffFields);
    assert.equal(fieldsOf("diff").baseCached, false);

    records.length = 0;
    await call(config, deps, {});
    assert.deepEqual(summary(), [
      ["debug", "tool.call"],
      ["debug", "sync"],
      ["debug", "base.cache.hit"],
      ["info", "diff"],
      ["info", "tool.result"],
    ]);
    assert.deepEqual(fieldsOf("base.cache.hit"), { sha });
    assert.deepEqual(Object.keys(fieldsOf("diff")), diffFields);
    assert.equal(fieldsOf("diff").baseCached, true);
  });

  test("git errors pass through; invalid arguments are errors", async (t) => {
    const { repo, config, deps } = setup(t);
    const message = async (args: unknown) => {
      const r = await call(config, deps, args);
      assert.equal(r.isError, true);
      return r.content[0].text;
    };
    assert.equal(await message({ base: "nope" }), "base ref 'nope' does not exist or is not a commit");
    assert.equal(await message({ base: "--evil" }), "base ref is not a valid git ref name");
    assert.match(await message({ maxItems: 0 }), /^Error: Invalid arguments for diff_vs_base/);
    repo.git("checkout", "-q", "--orphan", "island");
    repo.commit("island");
    assert.match(await message({ base: "main" }), /share no history/);
  });

  test("a base without common history is skipped: base.skipped and a note naming both", async (t) => {
    const { repo, config, deps } = setup(t);
    repo.git("branch", "-m", "main", "master");
    repo.git("checkout", "-q", "--orphan", "island");
    repo.git("update-ref", "refs/remotes/origin/main", repo.commit("island"));
    repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    repo.git("checkout", "-q", "-f", "master");
    const r = await diffVsBase(config, {}, deps);
    assert.deepEqual([r.base.ref, r.base.skipped], ["master", ["origin/main"]]);
    assert.equal(
      r.notes[0],
      "Compared with 'master': HEAD shares no history with 'origin/main' (skipped). Pass base or set CODEGRAPH_BASE_BRANCH to compare with another.",
    );
    await assert.rejects(diffVsBase(config, { base: "origin/main" }, deps), /'origin\/main' share no history/);
  });

  test("a base that needed no fallback has no skipped field", async (t) => {
    const { config, deps } = setup(t);
    assert.equal("skipped" in (await diffVsBase(config, {}, deps)).base, false);
  });

  test("outside a git repository", async (t) => {
    const { config, deps } = setup(t);
    const plain = tempDir(t, "codegraph-plain-");
    writeFiles(plain, { "a.ts": "export const a = 1;\n" });
    const r = await call({ ...config, directory: plain }, deps, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /is not a git work tree/);
  });
});
