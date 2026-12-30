// Domain queries against an in-memory GraphReader: every estimate_change branch and the
// traversal caps, without any database. Plus the cypher_read guard.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { storeKey } from "../src/access/graph-store/stores.ts";
import type {
  Direction,
  EntityRow,
  ExcludedTarget,
  GraphReader,
  Neighbor,
  PossibleCaller,
  RawQueryPort,
  Row,
} from "../src/contracts/store.ts";
import {
  LIST_CAP,
  MAX_VISITED,
  TEST_CAP,
  cypherRead,
  estimateChange,
  findEntity,
  impact,
  testsFor,
} from "../src/engines/analysis/queries.ts";

/** Reader answering from a script: dependents of the target, importers, history, coupling. */
class ScriptedReader implements GraphReader, RawQueryPort {
  readonly dialect = "ladybug" as const;
  raw: { query: string; params: Row }[] = [];
  opts: {
    target: EntityRow;
    dependents: EntityRow[];
    importers?: { file: string; isTest: boolean; testEntry: boolean }[];
    commits?: number;
    coupling?: { file: string; coChanges: number }[];
    byName?: EntityRow[];
    possible?: PossibleCaller[];
    excluded?: ExcludedTarget[];
  };
  constructor(opts: ScriptedReader["opts"]) {
    this.opts = opts;
  }
  async loadedFrom() {
    return "/repo";
  }
  async findByName(_r: string, name: string) {
    return (this.opts.byName ?? []).filter((e) => e.qname === name);
  }
  async searchByName(_r: string, fragment: string) {
    return (this.opts.byName ?? []).filter((e) => e.qname.toLowerCase().includes(fragment.toLowerCase()));
  }
  async entitiesNamed() {
    return [this.opts.target];
  }
  async fileNode(): Promise<EntityRow[]> {
    return [];
  }
  async idsInFiles(_r: string, _files: string[]): Promise<string[]> {
    return [];
  }
  async entitiesIn(_r: string, _files: string[]): Promise<EntityRow[]> {
    return [];
  }
  async neighbors(_r: string, ids: string[], _d: Direction, maxRows: number): Promise<Neighbor[]> {
    if (!ids.includes(this.opts.target.id)) return [];
    return this.opts.dependents.map((d) => ({ ...d, via: "CALLS" })).slice(0, maxRows);
  }
  async possibleCallers(_r: string, ids: string[], maxRows: number) {
    return (this.opts.possible ?? []).filter((c) => ids.includes(c.targetId)).slice(0, maxRows);
  }
  asksExcluded: string[] = [];
  async excludedFromInference(_r: string, ids: string[]) {
    this.asksExcluded = ids;
    return this.opts.excluded ?? [];
  }
  async importersOf(_r: string, files: string[]) {
    return files.includes(this.opts.target.file) ? (this.opts.importers ?? []) : [];
  }
  async importsOf() {
    return [];
  }
  async externalPackages() {
    return [];
  }
  async fileHistory() {
    return { commits: this.opts.commits ?? 0, churn: 5 };
  }
  async coChanges() {
    return this.opts.coupling ?? [];
  }
  async rawQuery(repo: string, query: string, params: Row) {
    this.raw.push({ query, params: { ...params, repo } });
    return [{ ok: 1 }];
  }
}

const target: EntityRow = {
  id: "t",
  kind: "Function",
  file: "src/core/a.ts",
  qname: "f",
  cc: 25,
  exported: true,
  module: "src/core",
  loc: 30,
};
const dep = (i: number, module: string, isTest = false): EntityRow => ({
  id: `d${i}`,
  kind: "Function",
  file: isTest ? `test/t${i}.ts` : `${module}/f${i}.ts`,
  qname: `g${i}`,
  module,
  isTest,
  testEntry: isTest,
});

describe("possible callers", () => {
  const caller = (id: string, file: string, line: number, targetId: string, isTest = false): PossibleCaller => ({
    id,
    file,
    qname: id,
    isTest,
    line,
    targetId,
    targetFile: "src/core/a.ts",
    targetQname: targetId === "t" ? "f" : "g1",
    candidates: 2,
  });
  const run = (possible: PossibleCaller[]) => {
    const g = new ScriptedReader({ target, dependents: [dep(1, "src/api")], possible });
    return estimateChange(g, "r", [{ path: "src/core/a.ts", name: "f" }]).then(async (e) => ({
      estimate: e,
      impact: await impact(g, "r", [{ path: "src/core/a.ts", name: "f" }]),
    }));
  };

  test("targets first, production before tests, then by position; known callers are left out", async () => {
    const { estimate, impact: r } = await run([
      caller("onDependent", "a.ts", 1, "d1"),
      caller("late", "c.ts", 9, "t"),
      caller("early", "c.ts", 2, "t"),
      caller("spec", "b.test.ts", 0, "t", true),
      caller("d1", "src/api/f1.ts", 3, "t"),
      caller("t", "src/core/a.ts", 4, "d1"),
    ]);
    const item = (file: string, qname: string, line: number, calls: string) => ({
      file,
      qname,
      line,
      calls: [calls],
      candidates: 2,
    });
    assert.deepEqual(r.possibleCallers, {
      total: 4,
      truncated: false,
      items: [
        item("c.ts", "early", 2, "f"),
        item("c.ts", "late", 9, "f"),
        { ...item("b.test.ts", "spec", 0, "f"), isTest: true },
        item("a.ts", "onDependent", 1, "g1"),
      ],
    });
    assert.equal(estimate.signals.possibleCallers, 4);
    const without = await run([]);
    assert.equal(estimate.score, without.estimate.score);
    assert.deepEqual({ ...r, possibleCallers: undefined }, { ...without.impact, possibleCallers: undefined });
  });

  test("one item per caller, line and candidate count; a mixed group counts as reaching a target", async () => {
    const onTarget = caller("both", "z.ts", 5, "t");
    const onDependent = caller("both", "z.ts", 5, "d1");
    const { estimate, impact: r } = await run([
      caller("dependentOnly", "a.ts", 1, "d1"),
      onDependent,
      onTarget,
      { ...onTarget, targetQname: "g1" },
      { ...onDependent, targetQname: "other", candidates: 3 },
      { ...onTarget, line: 7 },
      { ...onTarget, candidates: 4 },
    ]);
    assert.deepEqual(
      r.possibleCallers.items.map((i) => [i.qname, i.line, i.calls, i.candidates]),
      [
        ["both", 5, ["f", "g1"], 2],
        ["both", 5, ["f"], 4],
        ["both", 7, ["f"], 2],
        ["dependentOnly", 1, ["g1"], 2],
        ["both", 5, ["other"], 3],
      ],
    );
    assert.equal(r.possibleCallers.total, 5);
    assert.equal(estimate.signals.possibleCallers, 5);
  });

  test("the list is capped, the total is not", async () => {
    // Every call has two rows: the cap applies to the grouped items.
    const many = Array.from({ length: LIST_CAP + 1 }, (_, i) => caller(`c${i}`, "c.ts", i, "t")).flatMap((c) => [
      c,
      { ...c, targetQname: "g1" },
    ]);
    const { impact: r } = await run(many);
    assert.deepEqual(
      [r.possibleCallers.total, r.possibleCallers.truncated, r.possibleCallers.items.length],
      [LIST_CAP + 1, true, LIST_CAP],
    );
  });

  test("a full page from the store is reported as truncated", async () => {
    const full = Array.from({ length: MAX_VISITED * 2 }, () => caller("d1", "c.ts", 0, "t"));
    const { impact: r } = await run(full);
    assert.deepEqual(r.possibleCallers, { total: 0, truncated: true, items: [] });
  });
});

describe("test lists", () => {
  test("a reached helper expands to the entries importing it, up to 3 hops", async () => {
    const helper = { ...dep(1, "test", true), file: "test/helpers.ts", testEntry: false };
    class Chain extends ScriptedReader {
      async importersOf(_r: string, files: string[]) {
        const rows: Record<string, { file: string; isTest: boolean; testEntry: boolean }[]> = {
          "test/helpers.ts": [
            { file: "src/x.ts", isTest: false, testEntry: false },
            { file: "test/h2.ts", isTest: true, testEntry: false },
          ],
          "test/h2.ts": [
            { file: "test/h2.ts", isTest: true, testEntry: false },
            { file: "a.test.ts", isTest: true, testEntry: true },
          ],
        };
        return files.flatMap((f) => rows[f] ?? []);
      }
    }
    const g = new Chain({ target, dependents: [helper, dep(2, "test", true)] });
    const r = await impact(g, "r", [{ path: "src/core/a.ts", name: "f" }]);
    // t2 is a direct dependent; a.test.ts is two import hops past the helper.
    assert.deepEqual(r.tests, ["test/t2.ts", "a.test.ts"]);
    assert.equal(r.summary.testFiles, 2);
  });

  test("a helper no entry imports (conftest.py, setup files) stays in the list", async () => {
    const conftest = { ...dep(1, "test", true), file: "tests/conftest.py", testEntry: false };
    const used = { ...dep(3, "test", true), file: "tests/helpers.py", testEntry: false };
    class Imports extends ScriptedReader {
      async importersOf(_r: string, files: string[]) {
        const rows: Record<string, { file: string; isTest: boolean; testEntry: boolean }[]> = {
          "tests/helpers.py": [{ file: "tests/test_a.py", isTest: true, testEntry: true }],
        };
        return files.flatMap((f) => rows[f] ?? []);
      }
    }
    const g = new Imports({ target, dependents: [conftest, used] });
    const r = await impact(g, "r", [{ path: "src/core/a.ts", name: "f" }]);
    assert.deepEqual(r.tests, ["tests/conftest.py", "tests/test_a.py"]);
  });
});

describe("targets excluded from inference", () => {
  const TARGET = [{ path: "src/core/a.ts", name: "f" }];
  const item = (i: number): ExcludedTarget => ({
    name: `C${String(i).padStart(2, "0")}.get`,
    file: "src/core/a.ts",
    reason: "common-name",
  });
  const run = (excluded: ExcludedTarget[]) =>
    impact(new ScriptedReader({ target, dependents: [], excluded }), "r", TARGET);

  test("omitted when there are none", async () => {
    assert.equal("excluded" in (await run([])).possibleCallers, false);
  });

  test("listed by file then name, asked for the targets only", async () => {
    const other: ExcludedTarget = { name: "z", file: "src/a.ts", reason: "many-candidates" };
    const g = new ScriptedReader({ target, dependents: [dep(1, "src/api")], excluded: [item(2), item(1), other] });
    const r = await impact(g, "r", TARGET);
    assert.deepEqual(r.possibleCallers.excluded, { total: 3, truncated: false, items: [other, item(1), item(2)] });
    assert.deepEqual(g.asksExcluded, ["t"]);
  });

  test("capped like the other lists, and says so", async () => {
    const r = await run(Array.from({ length: LIST_CAP + 1 }, (_, i) => item(i)));
    const { excluded } = r.possibleCallers;
    assert.deepEqual([excluded?.total, excluded?.truncated, excluded?.items.length], [LIST_CAP + 1, true, LIST_CAP]);
    assert.equal(r.possibleCallers.truncated, false);
  });
});

describe("complete test lists", () => {
  const TARGET = [{ path: "src/core/a.ts", name: "f" }];
  type Importer = { file: string; isTest: boolean; testEntry: boolean };

  /** Reader over a call graph given as `id -> direct dependents` (the target is "t"). */
  class Layered extends ScriptedReader {
    edges: Record<string, EntityRow[]>;
    imports: Record<string, Importer[]>;
    asked: string[] = [];
    constructor(edges: Record<string, EntityRow[]>, imports: Record<string, Importer[]> = {}) {
      super({ target, dependents: [] });
      this.edges = edges;
      this.imports = imports;
    }
    async neighbors(_r: string, ids: string[], _d: Direction, maxRows: number): Promise<Neighbor[]> {
      return ids.flatMap((id) => (this.edges[id] ?? []).map((n) => ({ ...n, via: "CALLS" }))).slice(0, maxRows);
    }
    async possibleCallers(_r: string, ids: string[]) {
      this.asked = ids;
      return [];
    }
    async importersOf(_r: string, files: string[]) {
      return files.flatMap((f) => this.imports[f] ?? []);
    }
  }

  const node = (id: string, file: string, isTest = false): EntityRow => ({
    id,
    kind: "Function",
    file,
    qname: id,
    module: file.split("/")[0],
    isTest,
    testEntry: isTest,
  });
  const prod = (i: number) => node(`p${i}`, `src/p${i}.ts`);
  const spec = (i: number | string) => node(`s${i}`, `test/s${i}.test.ts`, true);
  const specs = (n: number) => Array.from({ length: n }, (_, i) => spec(String(i).padStart(3, "0")));
  /** t <- p1 <- ... <- p{n} <- last */
  const chain = (n: number, last: EntityRow[]) => {
    const ids = ["t", ...Array.from({ length: n }, (_, i) => `p${i + 1}`)];
    return Object.fromEntries(ids.map((id, i) => [id, i < n ? [prod(i + 1)] : last]));
  };
  const all = async (g: GraphReader, depth?: number) => ({
    impact: await impact(g, "r", TARGET, depth),
    estimate: await estimateChange(g, "r", TARGET, depth),
    testsFor: await testsFor(g, "r", TARGET),
  });

  test("75 tests are all listed", async () => {
    const r = await all(new Layered({ t: specs(75) }));
    assert.equal(r.impact.tests.length, 75);
    assert.deepEqual([r.impact.testsTotal, r.impact.testsTruncated, r.impact.summary.testFiles], [75, false, 75]);
    assert.deepEqual([r.estimate.testsToRun.length, r.estimate.testsTotal, r.estimate.testsTruncated], [75, 75, false]);
    assert.deepEqual([r.testsFor.tests.length, r.testsFor.total, r.testsFor.truncated], [75, 75, false]);
  });

  test("201 tests: 200 are listed, with the total and the cut mark", async () => {
    const r = await all(new Layered({ t: specs(TEST_CAP + 1) }));
    assert.equal(TEST_CAP, 200);
    assert.deepEqual([r.impact.tests.length, r.impact.testsTotal, r.impact.testsTruncated], [200, 201, true]);
    assert.equal(r.impact.summary.truncated, false);
    assert.deepEqual(
      [r.estimate.testsToRun.length, r.estimate.testsTotal, r.estimate.testsTruncated],
      [200, 201, true],
    );
    assert.deepEqual([r.testsFor.tests.length, r.testsFor.total, r.testsFor.truncated], [200, 201, true]);
    const exact = await testsFor(new Layered({ t: specs(TEST_CAP) }), "r", TARGET);
    assert.deepEqual([exact.total, exact.truncated], [200, false]);
  });

  test("closest tests first, then by path in code-unit order; a cut drops the farthest", async () => {
    const near = [spec("b"), spec("a"), spec("B")];
    const r = await testsFor(new Layered({ t: [prod(1), ...near], p1: [spec("0")] }), "r", TARGET);
    assert.deepEqual(r.tests, ["test/sB.test.ts", "test/sa.test.ts", "test/sb.test.ts", "test/s0.test.ts"]);
    const cut = await testsFor(new Layered({ t: [prod(1), ...specs(TEST_CAP)], p1: [spec("-far")] }), "r", TARGET);
    assert.equal(cut.tests.includes("test/s-far.test.ts"), false);
    assert.deepEqual([cut.total, cut.truncated], [201, true]);
  });

  test("direct importers count as distance 1; an entry replacing a helper adds its import hops", async () => {
    const helper = { ...node("h", "test/h.ts", true), testEntry: false };
    const entry = (file: string) => ({ file, isTest: true, testEntry: true });
    const g = new Layered(
      { t: [prod(1), helper], p1: [spec("a")] },
      {
        "test/h.ts": [{ file: "test/h2.ts", isTest: true, testEntry: false }, entry("test/one-hop.test.ts")],
        "test/h2.ts": [entry("test/two-hops.test.ts"), entry("test/imports.test.ts")],
        "src/core/a.ts": [entry("test/imports.test.ts")],
      },
    );
    // imports.test.ts: 1 as an importer (not 3 through the helpers); s0 and one-hop: 2; two-hops: 3.
    assert.deepEqual((await testsFor(g, "r", TARGET)).tests, [
      "test/imports.test.ts",
      "test/one-hop.test.ts",
      "test/sa.test.ts",
      "test/two-hops.test.ts",
    ]);
  });

  test("tests are searched past depth; dependents and possible callers stay within it", async () => {
    const g = new Layered(chain(7, [spec("end")]));
    const r = await impact(g, "r", TARGET, 3);
    assert.deepEqual(r.tests, ["test/send.test.ts"]);
    assert.deepEqual([r.summary.depthLimited, r.summary.truncated, r.testsTruncated], [true, false, false]);
    assert.deepEqual([r.summary.directDependents, r.summary.transitiveDependents, r.summary.files], [1, 3, 3]);
    assert.deepEqual(
      r.byFile.map((f) => f.file),
      ["src/p1.ts", "src/p2.ts", "src/p3.ts"],
    );
    assert.deepEqual(r.summary.modules, ["src"]);
    assert.deepEqual(g.asked, ["t", "p1", "p2", "p3"]);
    assert.deepEqual((await testsFor(g, "r", TARGET)).tests, ["test/send.test.ts"]);
    assert.deepEqual((await estimateChange(g, "r", TARGET)).testsToRun, ["test/send.test.ts"]);
  });

  test("depthLimited only when a dependent exists beyond depth", async () => {
    const exact = new Layered(chain(2, [prod(3)]));
    assert.equal((await impact(exact, "r", TARGET, 3)).summary.depthLimited, false);
    assert.equal((await impact(exact, "r", TARGET, 2)).summary.depthLimited, true);
    // A cycle back to an earlier node is not a dependent beyond depth.
    const cycle = new Layered({ t: [prod(1)], p1: [prod(1)] });
    assert.equal((await impact(cycle, "r", TARGET, 1)).summary.depthLimited, false);
    // Nor is the File node of the target's own file.
    const own = new Layered({ t: [prod(1)], p1: [{ ...node("own", target.file), kind: "File" }] });
    assert.equal((await impact(own, "r", TARGET, 1)).summary.depthLimited, false);
  });

  const noTest = "no test reaches the targets";
  const cutReason = "no test found before the search limit";
  const many = (n: number) => Array.from({ length: n }, (_, i) => prod(i + 10));

  test("a graph over MAX_VISITED never claims that no test reaches the targets", async () => {
    // Cut within depth.
    const near = await all(new Layered({ t: many(MAX_VISITED) }));
    assert.deepEqual([near.impact.summary.truncated, near.impact.testsTruncated], [true, true]);
    assert.equal(near.impact.summary.depthLimited, false);
    assert.equal(near.testsFor.truncated, true);
    // Cut beyond depth: what impact reports about dependents is complete, the search for tests is not.
    const edges = { t: [prod(1)], p1: many(MAX_VISITED) };
    const far = await all(new Layered(edges), 1);
    assert.deepEqual(
      [far.impact.summary.truncated, far.impact.summary.depthLimited, far.impact.testsTruncated],
      [false, true, true],
    );
    assert.equal(far.impact.summary.transitiveDependents, 1);
    assert.deepEqual([far.estimate.signals.truncated, far.estimate.testsTruncated], [false, true]);
    for (const r of [near, far]) {
      assert.ok(r.estimate.reasons.includes(cutReason));
      assert.ok(!r.estimate.reasons.includes(noTest));
    }
    // The limit is not scored: the same dependents without the cut and with a test score the same.
    const tested = await estimateChange(new Layered({ t: [prod(1)], p1: [spec(1)] }), "r", TARGET, 1);
    assert.equal(far.estimate.score, tested.score);
  });

  test("visited exactly up to MAX_VISITED with nothing left is not a cut", async () => {
    const r = await all(new Layered({ t: many(MAX_VISITED - 1) }));
    assert.deepEqual([r.impact.summary.truncated, r.impact.testsTruncated], [false, false]);
    assert.ok(r.estimate.reasons.includes(noTest));
  });

  test("a node past MAX_VISITED right after depth is a real dependent beyond it", async () => {
    const g = new Layered({ t: many(MAX_VISITED - 1), p10: [prod(1)] });
    const r = await impact(g, "r", TARGET, 1);
    assert.deepEqual([r.summary.truncated, r.summary.depthLimited, r.testsTruncated], [false, true, true]);
  });

  test("a full store page cuts the search for tests, at any hop and in the importers", async () => {
    const page = <T>(n: number, row: T) => Array.from({ length: n }, () => row);
    const hop = await impact(new Layered({ t: [prod(1)], p1: page(MAX_VISITED * 2, spec(1)) }), "r", TARGET, 1);
    assert.deepEqual([hop.summary.truncated, hop.testsTruncated], [false, true]);
    const entry = { file: "test/x.test.ts", isTest: true, testEntry: true };
    const direct = await testsFor(new Layered({}, { "src/core/a.ts": page(MAX_VISITED, entry) }), "r", TARGET);
    assert.deepEqual([direct.total, direct.truncated], [1, true]);
    const helper = { ...node("h", "test/h.ts", true), testEntry: false };
    const viaHelper = await testsFor(
      new Layered({ t: [helper] }, { "test/h.ts": page(MAX_VISITED, entry) }),
      "r",
      TARGET,
    );
    assert.deepEqual([viaHelper.total, viaHelper.truncated], [1, true]);
  });
});

describe("file targets", () => {
  const file: EntityRow = { id: "F", kind: "File", file: "src/core/a.ts", qname: "a.ts", loc: 100, module: "src/core" };
  const entity = (id: string, cc: number, exported: boolean): EntityRow => ({
    ...target,
    id,
    qname: id,
    cc,
    exported,
    loc: 10,
  });
  const declared = [entity("t", 25, true), entity("u", 3, true), entity("v", 40, false)];

  class Declaring extends ScriptedReader {
    asked: string[][] = [];
    async fileNode() {
      return [file];
    }
    async idsInFiles(_r: string, files: string[]) {
      return files.includes(file.file) ? [file.id, ...declared.map((e) => e.id)] : [];
    }
    async entitiesIn(_r: string, files: string[]) {
      this.asked.push(files);
      return declared.filter((e) => files.includes(e.file));
    }
  }
  const reader = () => new Declaring({ target: declared[0], dependents: [dep(1, "src/api")] });

  test("complexity is the maximum and exports are counted over the entities of the file", async () => {
    const g = reader();
    const r = await estimateChange(g, "r", [{ path: file.file }]);
    assert.deepEqual(
      [r.signals.targets, r.signals.targetLoc, r.signals.maxCyclomatic, r.signals.exportedTargets],
      [1, 100, 40, 2],
    );
    assert.deepEqual(g.asked, [[file.file]]);
    assert.ok(r.reasons.includes("very complex target (cyclomatic 40)"));
    assert.ok(r.reasons.includes("exported API used across modules"));
    assert.deepEqual(
      r.signals.crossModule,
      (await estimateChange(g, "r", [{ path: file.file, name: "t" }])).signals.crossModule,
    );
  });

  test("a file and one of its own entities count nothing twice", async () => {
    const r = await estimateChange(reader(), "r", [{ path: file.file }, { path: file.file, name: "t" }]);
    assert.deepEqual(
      [r.signals.targets, r.signals.targetLoc, r.signals.maxCyclomatic, r.signals.exportedTargets],
      [2, 10, 40, 2],
    );
  });
});

describe("hidden coupling against the full lists", () => {
  const TARGET = [{ path: "src/core/a.ts", name: "f" }];
  const coupled = (file: string) => [{ file, coChanges: 4 }];

  test("75 dependents: co-change with the last one is not hidden, and impact still caps its list", async () => {
    const dependents = Array.from({ length: 75 }, (_, i) => dep(100 + i, "src/api"));
    const last = "src/api/f174.ts";
    const g = new ScriptedReader({ target, dependents, coupling: coupled(last) });
    const r = await impact(g, "r", TARGET);
    assert.equal(r.byFile.length, LIST_CAP);
    assert.equal(r.summary.files, 75);
    assert.equal(
      r.byFile.some((f) => f.file === last),
      false,
    );
    assert.deepEqual((await estimateChange(g, "r", TARGET)).signals.hiddenCoupling, []);
  });

  test("75 importers: the last one is linked and all of them are counted", async () => {
    const importers = Array.from({ length: 75 }, (_, i) => ({
      file: `src/api/i${100 + i}.ts`,
      isTest: false,
      testEntry: false,
    }));
    const g = new ScriptedReader({ target, dependents: [], importers, coupling: coupled("src/api/i174.ts") });
    assert.equal((await impact(g, "r", TARGET)).importerFiles.length, LIST_CAP);
    const e = await estimateChange(g, "r", TARGET);
    assert.deepEqual(e.signals.hiddenCoupling, []);
    assert.ok(e.reasons.includes("75 dependent files (>15)"));
  });

  test("a test found beyond depth is linked, even past the test cap", async () => {
    const chain: Record<string, EntityRow[]> = {
      t: [dep(1, "src/api")],
      d1: [dep(2, "src/api")],
      d2: Array.from({ length: TEST_CAP + 1 }, (_, i) => dep(1000 + i, "src/api", true)),
    };
    class Deep extends ScriptedReader {
      async neighbors(_r: string, ids: string[]): Promise<Neighbor[]> {
        return ids.flatMap((id) => (chain[id] ?? []).map((n) => ({ ...n, via: "CALLS" })));
      }
    }
    const g = new Deep({ target, dependents: [], coupling: coupled(`test/t${1000 + TEST_CAP}.ts`) });
    const e = await estimateChange(g, "r", TARGET, 1);
    assert.equal(e.testsToRun.length, TEST_CAP);
    assert.equal(e.testsToRun.includes(`test/t${1000 + TEST_CAP}.ts`), false);
    assert.deepEqual([e.testsTotal, e.testsTruncated], [TEST_CAP + 1, true]);
    assert.deepEqual(e.signals.hiddenCoupling, []);
  });

  test("a reached helper replaced by the entries importing it is linked too", async () => {
    const helper = { ...dep(1, "test", true), file: "test/helpers.ts", testEntry: false };
    const chain: Record<string, EntityRow[]> = { t: [dep(2, "src/api")], d2: [helper] };
    class Helped extends ScriptedReader {
      async neighbors(_r: string, ids: string[]): Promise<Neighbor[]> {
        return ids.flatMap((id) => (chain[id] ?? []).map((n) => ({ ...n, via: "CALLS" })));
      }
      async importersOf(_r: string, files: string[]) {
        return files.includes("test/helpers.ts") ? [{ file: "test/a.test.ts", isTest: true, testEntry: true }] : [];
      }
    }
    const coupling = [...coupled("test/helpers.ts"), ...coupled("test/a.test.ts"), ...coupled("docs/x.ts")];
    const e = await estimateChange(new Helped({ target, dependents: [], coupling }), "r", TARGET, 1);
    assert.deepEqual(e.testsToRun, ["test/a.test.ts"]);
    assert.deepEqual(e.signals.hiddenCoupling, coupled("docs/x.ts"));
  });
});

describe("estimateChange heuristic", () => {
  test("large, cross-module, complex, untested hotspot with hidden coupling is XL", async () => {
    const dependents = Array.from({ length: 20 }, (_, i) => dep(i, i % 2 ? "src/api" : "src/web"));
    const g = new ScriptedReader({ target, dependents, commits: 12, coupling: [{ file: "docs/x.ts", coChanges: 3 }] });
    const r = await estimateChange(g, "r", [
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
    const mid = new ScriptedReader({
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
    const few = new ScriptedReader({
      target: { ...target, cc: 1, exported: false },
      dependents: [dep(1, "src/core"), dep(2, "src/core"), dep(3, "src/core"), dep(4, "test", true)],
      importers: [{ file: "src/core/b.ts", isTest: false, testEntry: false }],
    });
    const f = await estimateChange(few, "r", [{ path: "src/core/a.ts", name: "f" }]);
    assert.deepEqual(f.reasons, ["5 dependent files (3-5)"]);
    assert.equal(f.size, "S");
    const none = new ScriptedReader({
      target: { ...target, cc: 1, exported: false },
      dependents: [dep(4, "test", true)],
    });
    assert.equal((await estimateChange(none, "r", [{ path: "src/core/a.ts", name: "f" }])).score, 0);
  });

  test("traversals stop at MAX_VISITED and report truncation", async () => {
    const dependents = Array.from({ length: MAX_VISITED + 5 }, (_, i) => dep(i, "src/api"));
    const r = await impact(new ScriptedReader({ target, dependents }), "r", [{ path: "src/core/a.ts", name: "f" }]);
    assert.equal(r.summary.truncated, true);
    assert.equal(r.summary.transitiveDependents, MAX_VISITED - 1);
    // A hop the store had to cap is reported as truncated even under the visit limit.
    const capped = Array.from({ length: MAX_VISITED * 2 }, (_, i) => ({ ...dep(i % 10, "src/api") }));
    const c = await impact(new ScriptedReader({ target, dependents: capped }), "r", [
      { path: "src/core/a.ts", name: "f" },
    ]);
    assert.equal(c.summary.transitiveDependents, 10);
    assert.equal(c.summary.truncated, true);
  });

  test("sparse rows: targets sort deterministically, duplicate importers and self-file dependents are folded", async () => {
    const sparse = { id: "s", kind: "File", file: "src/core/a.ts" } as EntityRow;
    const rows = [
      { id: "a", kind: "Function" },
      { id: "b", kind: "Function", file: "src/core/a.ts" },
      { id: "c", kind: "Function", file: "src/core/a.ts", start: 4 },
      { id: "d", kind: "Function", file: "src/core/a.ts", start: 4, qname: "q" },
      { id: "e", kind: "Function", file: "src/core/a.ts", start: 4, qname: "p" },
      { id: "f", kind: "Function", file: "src/core/a.ts", start: 2, qname: "z" },
      { id: "g", kind: "Function", file: "src/core/a.ts" },
    ] as EntityRow[];
    class Sparse extends ScriptedReader {
      async entitiesNamed() {
        return rows;
      }
    }
    const g = new Sparse({
      target: sparse,
      dependents: [],
      importers: [
        { file: "src/x.ts", isTest: false, testEntry: false },
        { file: "src/x.ts", isTest: false, testEntry: false },
      ],
    });
    const r = await impact(g, "r", [{ path: "src/core/a.ts", name: "n" }]);
    assert.deepEqual(
      r.targets.map((t) => t.id),
      ["a", "b", "g", "f", "c", "e", "d"],
    );
    assert.deepEqual(r.importerFiles, ["src/x.ts"]);
    const e = await estimateChange(g, "r", [{ path: "src/core/a.ts", name: "n" }]);
    assert.equal(e.signals.targets, 7);
    // A File-kind dependent living in a target file is not counted as a dependent file.
    const self = new ScriptedReader({
      target: { ...target, cc: undefined, loc: undefined },
      dependents: [{ ...dep(1, "src/core"), kind: "File", file: target.file }],
    });
    const s = await impact(self, "r", [{ path: target.file, name: "f" }]);
    assert.equal(s.summary.files, 0);
  });

  test("findEntity: exact first, then substring; nulls are dropped", async () => {
    const byName = [
      { ...dep(1, "src"), qname: "Square", start: undefined },
      { ...dep(2, "src"), qname: "Square.area" },
    ];
    const g = new ScriptedReader({ target, dependents: [], byName });
    assert.deepEqual(
      (await findEntity(g, "r", "Square")).map((e) => [e.qname, "start" in e]),
      [["Square", false]],
    );
    assert.deepEqual(
      (await findEntity(g, "r", "squ")).map((e) => e.qname),
      ["Square", "Square.area"],
    );
  });
});

describe("cypherRead and store identity", () => {
  test("cypherRead binds the repo and caps rows and time", async () => {
    const g = new ScriptedReader({ target, dependents: [] });
    assert.deepEqual(await cypherRead(g, "r", "MATCH (n) RETURN n", { x: 1 }), [{ ok: 1 }]);
    assert.deepEqual(g.raw, [{ query: "MATCH (n) RETURN n", params: { x: 1, repo: "r" } }]);
  });

  test("storeKey identifies the target and the projection version", () => {
    assert.equal(storeKey(undefined), null);
    assert.equal(storeKey({ kind: "ladybug", dir: "/d" }), "ladybug:/d#p5");
  });
});
