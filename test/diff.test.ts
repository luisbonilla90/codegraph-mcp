import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Graph, GraphLink, GraphNode } from "../src/contracts/graph.ts";
import { diffGraphs } from "../src/engines/diff.ts";
import { buildIndex } from "../src/engines/indexing/ts-indexer.ts";
import { tempDir, writeFiles } from "./helpers.ts";

type Ent = { id: string; file: string; qname: string; start?: number; kind?: string };

// Mirrors what the builtin indexer emits: File nodes (name = path, data.sha), entities with
// file_id and data.qname/start, and typed links.
function graph(
  files: Record<string, string>,
  ents: Ent[],
  links: [string, string, string?][] = [],
  extra: GraphNode[] = [],
): Graph {
  const nodes: GraphNode[] = [{ id: "folder", name: "", type: "Folder", data: { children: [] } }];
  for (const [path, sha] of Object.entries(files)) {
    nodes.push({ id: `F:${path}`, name: path, type: "File", data: { sha } });
  }
  for (const e of ents) {
    const data: Record<string, unknown> = { qname: e.qname };
    if (e.start !== undefined) data.start = e.start;
    nodes.push({
      id: e.id,
      name: e.qname.split(".").pop(),
      type: e.kind ?? "Function",
      file_id: `F:${e.file}`,
      data,
    });
  }
  const mapped: GraphLink[] = links.map(([source_id, target_id, type]) => ({
    source_id,
    target_id,
    type: type ?? "Call",
    data: { count: 1 },
  }));
  return { nodes: [...nodes, ...extra], links: mapped };
}

const EMPTY_TOTALS = { edgesByType: {}, edgesByModule: {} };
const none = { items: [], total: 0, truncated: false };

describe("diffGraphs", () => {
  test("identical graphs produce an empty diff", () => {
    const g = graph({ "a.ts": "1" }, [{ id: "x", file: "a.ts", qname: "f", start: 0 }], [["x", "F:a.ts", "Import"]]);
    const d = diffGraphs(g, structuredClone(g));
    assert.deepEqual(d.files, { added: none, removed: none, modified: none });
    assert.deepEqual(d.entities, { added: none, removed: none, modified: none, inModifiedFiles: none });
    assert.deepEqual(d.edges, { sideEffects: none, introduced: none });
    assert.deepEqual(d.brokenDependents, none);
    assert.deepEqual(d.totals, EMPTY_TOTALS);
    assert.equal(d.truncated, false);
  });

  test("MayCall links are ignored: they are inferred by name", () => {
    const files = { "a.ts": "1", "b.ts": "2" };
    const entities = [
      { id: "f", file: "a.ts", qname: "f" },
      { id: "g", file: "b.ts", qname: "g" },
    ];
    const head = graph(files, entities, [["MayCall", "f", "g"]]);
    assert.deepEqual(
      diffGraphs(graph(files, entities), head),
      diffGraphs(graph(files, entities), graph(files, entities)),
    );
  });

  test("ids and moved lines are noise: homonyms match by order of start line", () => {
    const base = graph({ "a.ts": "1" }, [
      { id: "id1", file: "a.ts", qname: "dup", start: 10 },
      { id: "id2", file: "a.ts", qname: "dup", start: 2 },
      { id: "id3", file: "a.ts", qname: "dup" },
    ]);
    const head = graph({ "a.ts": "2" }, [
      { id: "other-b", file: "a.ts", qname: "dup", start: 40 },
      { id: "other-a", file: "a.ts", qname: "dup", start: 30 },
      { id: "other-c", file: "a.ts", qname: "dup" },
    ]);
    const d = diffGraphs(base, head);
    assert.equal(d.entities.added.total, 0);
    assert.equal(d.entities.removed.total, 0);
    assert.deepEqual(d.files.modified.items, ["a.ts"]);
    assert.deepEqual(d.entities.inModifiedFiles.items, []);
  });

  test("an extra homonym is reported as added with its line", () => {
    const base = graph({ "a.ts": "1" }, [{ id: "1", file: "a.ts", qname: "dup", start: 1 }]);
    const head = graph({ "a.ts": "2" }, [
      { id: "9", file: "a.ts", qname: "dup", start: 1 },
      { id: "8", file: "a.ts", qname: "dup", start: 5 },
      { id: "7", file: "a.ts", qname: "noStart" },
    ]);
    const d = diffGraphs(base, head);
    assert.deepEqual(d.entities.added.items, [
      { file: "a.ts", kind: "Function", qname: "dup", line: 5 },
      { file: "a.ts", kind: "Function", qname: "noStart" },
    ]);
    assert.deepEqual(d.entities.inModifiedFiles.items, [{ file: "a.ts", entities: 2 }]);
  });

  test("changedFiles lists every added and modified path, whatever maxItems", () => {
    const base = graph({ "m1.ts": "1", "m2.ts": "1", "same.ts": "1", "gone.ts": "1" }, []);
    const head = graph({ "m1.ts": "2", "m2.ts": "2", "same.ts": "1", "n2.ts": "1", "n1.ts": "1" }, []);
    const d = diffGraphs(base, head, { maxItems: 1 });
    assert.equal(d.files.added.items.length, 1);
    assert.deepEqual(d.changedFiles, { added: ["n1.ts", "n2.ts"], modified: ["m1.ts", "m2.ts"] });
  });

  test("files and entities added, removed and modified", () => {
    const base = graph({ "keep.ts": "1", "gone.ts": "1", "mod.ts": "1", "mod2.ts": "1", "mod3.ts": "1" }, [
      { id: "k", file: "keep.ts", qname: "k", start: 0 },
      { id: "g", file: "gone.ts", qname: "g", start: 0 },
      { id: "m1", file: "mod.ts", qname: "old", start: 0 },
    ]);
    const head = graph({ "keep.ts": "1", "new.ts": "1", "mod.ts": "2", "mod2.ts": "2", "mod3.ts": "2" }, [
      { id: "k", file: "keep.ts", qname: "k", start: 0 },
      { id: "n", file: "new.ts", qname: "n", start: 0, kind: "Class" },
      { id: "m2", file: "mod.ts", qname: "fresh", start: 3 },
      { id: "m3", file: "mod2.ts", qname: "fresh2", start: 3 },
      { id: "m4", file: "mod3.ts", qname: "fresh3", start: 3 },
    ]);
    const d = diffGraphs(base, head);
    assert.deepEqual(d.files.added.items, ["new.ts"]);
    assert.deepEqual(d.files.removed.items, ["gone.ts"]);
    assert.deepEqual(d.files.modified.items, ["mod.ts", "mod2.ts", "mod3.ts"]);
    assert.deepEqual(
      d.entities.added.items.map((e) => `${e.file}:${e.kind}:${e.qname}`),
      ["mod.ts:Function:fresh", "mod2.ts:Function:fresh2", "mod3.ts:Function:fresh3", "new.ts:Class:n"],
    );
    assert.deepEqual(
      d.entities.removed.items.map((e) => e.qname),
      ["g", "old"],
    );
    assert.deepEqual(d.entities.inModifiedFiles.items, [
      { file: "mod.ts", entities: 2 },
      { file: "mod2.ts", entities: 1 },
      { file: "mod3.ts", entities: 1 },
    ]);
  });

  test("barrel re-resolution is a side effect, a new call in a changed file is introduced", () => {
    const base = graph(
      { "app.ts": "1", "x.ts": "1", "y.ts": "1", "barrel.ts": "1" },
      [
        { id: "app", file: "app.ts", qname: "run", start: 0 },
        { id: "fx", file: "x.ts", qname: "work", start: 0 },
        { id: "fy", file: "y.ts", qname: "work", start: 0 },
      ],
      [
        ["app", "fx"],
        ["app", "F:barrel.ts", "Import"],
      ],
    );
    const head = graph(
      { "app.ts": "1", "x.ts": "1", "y.ts": "2", "barrel.ts": "2" },
      [
        { id: "app", file: "app.ts", qname: "run", start: 0 },
        { id: "fx", file: "x.ts", qname: "work", start: 0 },
        { id: "fy", file: "y.ts", qname: "work", start: 0 },
        { id: "extra", file: "y.ts", qname: "helper", start: 9 },
      ],
      [
        ["app", "fy"],
        ["app", "F:barrel.ts", "Import"],
        ["extra", "fx"],
        ["fy", "fx", "Reference"],
        ["F:y.ts", "F:x.ts", "Import"],
      ],
    );
    const d = diffGraphs(base, head);
    assert.deepEqual(d.edges.sideEffects.items, [
      {
        target: { file: "x.ts", kind: "Function", qname: "work", line: 0 },
        added: 0,
        removed: 1,
        byType: { Call: { added: 0, removed: 1 } },
        sources: [{ file: "app.ts", kind: "Function", qname: "run", line: 0 }],
      },
      {
        target: { file: "y.ts", kind: "Function", qname: "work", line: 0 },
        added: 1,
        removed: 0,
        byType: { Call: { added: 1, removed: 0 } },
        sources: [{ file: "app.ts", kind: "Function", qname: "run", line: 0 }],
      },
    ]);
    // Introduced: tie on size is broken by target key (x.ts before y.ts's File node).
    assert.deepEqual(
      d.edges.introduced.items.map((g) => [g.target.file, g.target.kind, g.added, g.removed]),
      [
        ["x.ts", "Function", 2, 0],
        ["x.ts", "File", 1, 0],
      ],
    );
    assert.deepEqual(d.edges.introduced.items[0].byType, {
      Call: { added: 1, removed: 0 },
      Reference: { added: 1, removed: 0 },
    });
    assert.deepEqual(d.totals.edgesByType, {
      Call: { added: 2, removed: 1 },
      Import: { added: 1, removed: 0 },
      Reference: { added: 1, removed: 0 },
    });
    assert.deepEqual(d.totals.edgesByModule, { ".": { added: 4, removed: 1 } });
  });

  test("an edge removed with its source file counts as introduced; groups sort by size then key", () => {
    const base = graph(
      { "gone.ts": "1", "t.ts": "1", "u.ts": "1" },
      [
        { id: "g", file: "gone.ts", qname: "g", start: 0 },
        { id: "t", file: "t.ts", qname: "t", start: 0 },
        { id: "u", file: "u.ts", qname: "u", start: 0 },
      ],
      [
        ["g", "t"],
        ["g", "u"],
        ["u", "t"],
      ],
    );
    const head = graph({ "t.ts": "1", "u.ts": "1" }, [
      { id: "t", file: "t.ts", qname: "t", start: 0 },
      { id: "u", file: "u.ts", qname: "u", start: 0 },
    ]);
    const d = diffGraphs(base, head);
    assert.deepEqual(
      d.edges.introduced.items.map((g) => [g.target.qname, g.removed, g.sources.map((x) => x.qname)]),
      [
        ["t", 1, ["g"]],
        ["u", 1, ["g"]],
      ],
    );
    // u (unchanged file) lost its call to t only because t's other side changed shape: side effect.
    assert.deepEqual(
      d.edges.sideEffects.items.map((g) => [g.target.qname, g.removed, g.sources.map((x) => x.qname)]),
      [["t", 1, ["u"]]],
    );
  });

  test("sources are capped at five and deduplicated", () => {
    const files: Record<string, string> = { "t.ts": "1" };
    const ents: Ent[] = [{ id: "t", file: "t.ts", qname: "t", start: 0 }];
    const links: [string, string, string?][] = [];
    for (let i = 0; i < 7; i++) {
      ents.push({ id: `s${i}`, file: "t.ts", qname: `s${i}`, start: i + 1 });
      links.push([`s${i}`, "t"], [`s${i}`, "t", "Reference"]);
    }
    const d = diffGraphs(graph(files, [ents[0]]), graph({ "t.ts": "2" }, ents, links));
    const group = d.edges.introduced.items[0];
    assert.equal(group.added, 14);
    assert.deepEqual(
      group.sources.map((s) => s.qname),
      ["s0", "s1", "s2", "s3", "s4"],
    );
  });

  test("brokenDependents: only sources in unchanged files; modified or removed sources are not reported", () => {
    const base = graph(
      { "lib.ts": "1", "a.ts": "1", "b.ts": "1", "gone.ts": "1" },
      [
        { id: "old", file: "lib.ts", qname: "old", start: 0 },
        { id: "other", file: "lib.ts", qname: "other", start: 4 },
        { id: "a", file: "a.ts", qname: "a", start: 0 },
        { id: "b", file: "b.ts", qname: "b", start: 0 },
        { id: "dead", file: "gone.ts", qname: "dead", start: 0 },
      ],
      [
        ["a", "old"],
        ["b", "old"],
        ["a", "other"],
        ["dead", "old"],
        ["F:a.ts", "old", "Import"],
        ["a", "F:gone.ts", "Import"],
        ["b", "other"],
      ],
    );
    const head = graph(
      { "lib.ts": "2", "a.ts": "1", "b.ts": "2" },
      [
        { id: "other", file: "lib.ts", qname: "other", start: 4 },
        { id: "a", file: "a.ts", qname: "a", start: 0 },
        { id: "b", file: "b.ts", qname: "b", start: 0 },
      ],
      [
        ["a", "other"],
        ["b", "other"],
      ],
    );
    const d = diffGraphs(base, head);
    assert.deepEqual(d.brokenDependents.items, [
      {
        removed: { file: "lib.ts", kind: "Function", qname: "old", line: 0 },
        dependents: [
          { file: "a.ts", kind: "File", qname: "a.ts" },
          { file: "a.ts", kind: "Function", qname: "a", line: 0 },
        ],
      },
    ]);
    // b.ts was modified (b no longer calls old), gone.ts was removed: neither is a dependent.
    assert.equal(d.brokenDependents.total, 1);
  });

  test("brokenDependents sort by number of dependents then by entity", () => {
    const base = graph(
      { "l.ts": "1", "u.ts": "1" },
      [
        { id: "p", file: "l.ts", qname: "p", start: 0 },
        { id: "q", file: "l.ts", qname: "q", start: 1 },
        { id: "r", file: "l.ts", qname: "r", start: 2 },
        { id: "u1", file: "u.ts", qname: "u1", start: 0 },
        { id: "u2", file: "u.ts", qname: "u2", start: 1 },
      ],
      [
        ["u1", "r"],
        ["u1", "q"],
        ["u1", "p"],
        ["u2", "p"],
      ],
    );
    const head = graph({ "l.ts": "2", "u.ts": "1" }, [
      { id: "u1", file: "u.ts", qname: "u1", start: 0 },
      { id: "u2", file: "u.ts", qname: "u2", start: 1 },
    ]);
    const d = diffGraphs(base, head);
    assert.deepEqual(
      d.brokenDependents.items.map((x) => [x.removed.qname, x.dependents.length]),
      [
        ["p", 2],
        ["q", 1],
        ["r", 1],
      ],
    );
  });

  test("dangling endpoints and malformed nodes are skipped", () => {
    const odd: GraphNode[] = [
      { id: "orphan", name: "orphan", type: "Function", file_id: "F:missing.ts", data: { qname: "orphan" } },
      { id: "nofile", name: "nofile", type: "Function" },
      { id: "notype", name: "notype", file_id: "F:a.ts" },
      { id: "nameless", type: "File" },
      { id: "dupfile", name: "a.ts", type: "File", data: { sha: "zzz" } },
      { id: "bare", type: "Function", file_id: "F:a.ts" },
    ];
    const g = graph({ "a.ts": "1" }, [{ id: "x", file: "a.ts", qname: "x", start: 0 }], [], odd);
    g.links.push(
      { source_id: "x", target_id: "nowhere", type: "Call" },
      { source_id: "nowhere", target_id: "x", type: "Call" },
      { source_id: "orphan", target_id: "x", type: "Call" },
      { source_id: "x", target_id: "folder", type: "Call" },
      { source_id: "x", target_id: "F:a.ts" },
    );
    const empty = graph({ "a.ts": "1" }, []);
    const d = diffGraphs(empty, g);
    // The sha of the first File node by id wins, so the duplicate does not mark the file modified.
    assert.equal(d.files.modified.total, 0);
    assert.deepEqual(
      d.entities.added.items.map((e) => e.qname),
      ["", "x"],
    );
    assert.deepEqual(d.totals.edgesByType, { "": { added: 1, removed: 0 } });
    assert.equal(d.edges.introduced.items[0].target.kind, "File");
  });

  test("file without sha equals file without sha; sha change is modified", () => {
    const noSha = (files: string[]): Graph => ({
      nodes: files.map((f) => ({ id: f, name: f, type: "File" })),
      links: [],
    });
    assert.equal(diffGraphs(noSha(["a.ts"]), noSha(["a.ts"])).files.modified.total, 0);
    assert.equal(diffGraphs(noSha(["a.ts"]), graph({ "a.ts": "1" }, [])).files.modified.total, 1);
  });

  test("maxItems caps every list and sets truncated; dependents are capped too", () => {
    const files: Record<string, string> = { "l.ts": "1" };
    const baseEnts: Ent[] = [];
    const links: [string, string, string?][] = [];
    for (let i = 0; i < 4; i++) {
      files[`f${i}.ts`] = "1";
      baseEnts.push({ id: `e${i}`, file: `f${i}.ts`, qname: `e${i}`, start: 0 });
      baseEnts.push({ id: `l${i}`, file: "l.ts", qname: `l${i}`, start: i });
      links.push([`e${i}`, "l0"]);
    }
    const base = graph(files, baseEnts, links);
    const head = graph(
      { ...files, "l.ts": "2" },
      baseEnts.filter((e) => e.id !== "l0"),
    );
    const d = diffGraphs(base, head, { maxItems: 2 });
    assert.equal(d.truncated, true);
    assert.equal(d.brokenDependents.items[0].dependents.length, 2);
    assert.equal(d.brokenDependents.total, 1);
    assert.equal(d.brokenDependents.truncated, false);
    // Only dependents were truncated: lists themselves fit.
    const wide = diffGraphs(base, graph(files, []), { maxItems: 2 });
    assert.equal(wide.entities.removed.items.length, 2);
    assert.equal(wide.entities.removed.total, 8);
    assert.equal(wide.entities.removed.truncated, true);
    assert.equal(wide.truncated, true);
    const roomy = diffGraphs(base, head, { maxItems: 10 });
    assert.equal(roomy.truncated, false);
  });

  test("shuffled input gives byte-identical output", () => {
    const files: Record<string, string> = { "src/a.ts": "1", "src/b.ts": "1", "lib/c.ts": "1" };
    const ents: Ent[] = [];
    const links: [string, string, string?][] = [];
    for (const f of Object.keys(files)) {
      for (let i = 0; i < 3; i++) {
        ents.push({ id: `${f}#${i}`, file: f, qname: i === 2 ? "dup" : `fn${i}`, start: i * 3 });
        ents.push({ id: `${f}@${i}`, file: f, qname: "dup", start: i * 3 + 1 });
      }
    }
    for (let i = 0; i < ents.length - 1; i++) links.push([ents[i].id, ents[i + 1].id, i % 2 ? "Call" : "Reference"]);
    const base = graph(files, ents, links);
    const head = graph(
      { ...files, "src/a.ts": "2", "new.ts": "1" },
      [...ents.slice(2), { id: "n", file: "new.ts", qname: "n", start: 0 }],
      links.slice(3),
    );
    const shuffle = <T>(xs: T[], seed: number): T[] => {
      const out = [...xs];
      let s = seed;
      for (let i = out.length - 1; i > 0; i--) {
        s = (s * 1103515245 + 12345) % 2147483648;
        const j = s % (i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    };
    const reorder = (g: Graph, seed: number): Graph => ({
      nodes: shuffle(g.nodes, seed),
      links: shuffle(g.links, seed + 1),
    });
    const expected = JSON.stringify(diffGraphs(base, head));
    assert.notEqual(expected, JSON.stringify(diffGraphs(base, base)));
    for (const seed of [1, 2, 3, 4]) {
      assert.equal(JSON.stringify(diffGraphs(reorder(base, seed), reorder(head, seed + 10))), expected);
    }
  });
});

describe("diffGraphs with the builtin indexer", () => {
  test("ordinal shift is not noise; a barrel re-export change is a side effect", (t) => {
    const common = {
      "package.json": '{"name":"fixture"}\n',
      "tsconfig.json": '{"compilerOptions":{"target":"es2022","module":"esnext","moduleResolution":"bundler"}}\n',
      "src/x.ts": "export function work(): number {\n  return 1;\n}\n",
      "src/y.ts": "export function work(): number {\n  return 2;\n}\n",
      "src/app.ts": 'import { work } from "./barrel";\nexport function run(): number {\n  return work();\n}\n',
    };
    const baseFiles = {
      ...common,
      "src/barrel.ts": 'export { work } from "./x";\n',
      "src/dup.ts": "export const a = {\n  go() {\n    return 1;\n  },\n};\nexport const b = 1;\n",
    };
    const headFiles = {
      ...common,
      "src/barrel.ts": 'export { work } from "./y";\n',
      // Shifts every line and inserts a homonym-free helper before the existing declarations.
      "src/dup.ts":
        "// header\n// header\nexport function z() {\n  return 0;\n}\nexport const a = {\n  go() {\n    return 1;\n  },\n};\nexport const b = 1;\n",
    };
    const root = tempDir(t);
    writeFiles(join(root, "base"), baseFiles);
    writeFiles(join(root, "head"), headFiles);
    const d = diffGraphs(buildIndex(join(root, "base"), "r"), buildIndex(join(root, "head"), "r"));

    assert.deepEqual(d.files.modified.items, ["src/barrel.ts", "src/dup.ts"]);
    assert.deepEqual(
      d.entities.added.items.map((e) => `${e.file}:${e.qname}`),
      ["src/dup.ts:z"],
    );
    assert.equal(d.entities.removed.total, 0);
    // app.ts is unchanged; its call to work() now resolves to y.ts instead of x.ts.
    const effects = d.edges.sideEffects.items;
    assert.deepEqual(
      effects.map((g) => [g.target.file, g.target.qname, g.added, g.removed]),
      [
        ["src/x.ts", "work", 0, 1],
        ["src/y.ts", "work", 1, 0],
      ].sort(),
    );
    assert.deepEqual(effects[0].sources, [{ file: "src/app.ts", kind: "Function", qname: "run", line: 1 }]);
  });
});

test("empty graphs", () => {
  const d = diffGraphs({ nodes: [], links: [] }, { nodes: [], links: [] }, { maxItems: 1 });
  assert.equal(d.truncated, false);
});
