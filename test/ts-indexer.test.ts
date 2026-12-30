import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { dirname } from "node:path";
import { describe, test } from "node:test";
import ts from "typescript";
import { walkSources } from "../src/access/repository/walk.ts";
import type { BuiltinGraph, GraphNode } from "../src/contracts/graph.ts";
import type { IndexFs } from "../src/contracts/repository.ts";
import {
  buildIndex,
  buildIndexFrom,
  cyclomatic,
  isTestEntry,
  isTestPath,
  packageName,
  stableId,
} from "../src/engines/indexing/ts-indexer.ts";
import { tempDir, writeFiles } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];

/** Fixture covering docs/indexer-use-cases.md §3–§6 for JS/TS. */
const FILES: Record<string, string> = {
  "src/a.ts": ["export function foo() { return 1; }", ""].join("\n"),
  "src/b.ts": [
    "export function foo() { return 2; }",
    "export function helper(x: number) { return x > 0 && x < 10 ? x : 0; }",
    "",
  ].join("\n"),
  "src/index.ts": ['export * from "./b";', ""].join("\n"),
  "src/use.ts": [
    'import { foo as bar } from "./b";',
    'import { helper } from "./index";',
    'import * as A from "./a";',
    'import React from "react";',
    'import { readFileSync } from "node:fs";',
    "export function main() {",
    "  bar();",
    "  A.foo();",
    "  readFileSync('x');",
    "  return [1, 2].map(helper);",
    "}",
    "",
  ].join("\n"),
  "src/shapes.ts": [
    "export interface Drawable { draw(): void }",
    "export type Point = { x: number };",
    "export enum Color { Red }",
    "export abstract class Shape implements Drawable {",
    "  abstract area(): number;",
    "  draw() { this.area(); }",
    "}",
    "export class Circle extends Shape {",
    "  constructor(private r: number) { super(); }",
    "  area() { return this.r; }",
    "  get radius() { return this.r; }",
    "  handle = () => this.area();",
    "}",
    "export function make(): Shape { return new Circle(1); }",
    "function over(a: string): string;",
    "function over(a: number): number;",
    "function over(a: unknown) { return a; }",
    "export const useOver = () => over(1);",
    "",
  ].join("\n"),
  "src/view.tsx": [
    'import { make } from "./shapes";',
    "export const Child = () => <div />;",
    "export function Parent() { make(); return <Child />; }",
    "",
  ].join("\n"),
  "lib/cjs.js": [
    "exports.handler = function () { return util(); };",
    "function util() { return 1; }",
    "module.exports.other = () => 2;",
    "",
  ].join("\n"),
  "lib/use-cjs.js": ['const { handler } = require("./cjs");', "function go() { return handler(); }", ""].join("\n"),
  "test/use.test.ts": ['import { main } from "../src/use";', "main();", ""].join("\n"),
  "broken.ts": ["export function ok() { return 1; }", "export function bad( {", ""].join("\n"),
  "src/types.d.ts": "declare const X: number;\n",
  "node_modules/react/index.js": "module.exports = {};\n",
  ".hidden/secret.ts": "export function secret() {}\n",
  "README.md": "# not code\n",
};

function index(t: TestContext, files = FILES): { g: BuiltinGraph; repo: string } {
  const repo = join(tempDir(t), "repo");
  writeFiles(repo, files);
  return { g: buildIndex(repo, "fixture"), repo };
}

function helpers(g: BuiltinGraph) {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const fileOf = (n: GraphNode) => (n.type === "File" ? n.name : byId.get(n.file_id ?? "")?.name);
  const label = (id: string) => {
    const n = byId.get(id) as GraphNode;
    return n.type === "File" ? (n.name as string) : `${fileOf(n)}:${n.data?.qname}`;
  };
  const links = (type: string) =>
    g.links.filter((l) => l.type === type).map((l) => `${label(l.source_id)} -> ${label(l.target_id)}`);
  const entity = (file: string, qname: string) =>
    g.nodes.find((n) => n.type !== "File" && n.type !== "Folder" && fileOf(n) === file && n.data?.qname === qname);
  return { byId, links, entity, label };
}

describe("buildIndex: discovery and structure", () => {
  test("indexes JS/TS sources only, skips dot dirs, node_modules and .d.ts", (t) => {
    const { g } = index(t);
    const files = g.nodes.filter((n) => n.type === "File").map((n) => n.name);
    assert.deepEqual(files, [
      "broken.ts",
      "lib/cjs.js",
      "lib/use-cjs.js",
      "src/a.ts",
      "src/b.ts",
      "src/index.ts",
      "src/shapes.ts",
      "src/use.ts",
      "src/view.tsx",
      "test/use.test.ts",
    ]);
    assert.deepEqual(g.stats.skipped, [{ rel: "src/types.d.ts", reason: "declaration" }]);
    assert.equal(g.generator, "codegraph-builtin/11");
    assert.equal(g.repo, "fixture");
  });

  test("folders chain to the root; file children are top-level entities only", (t) => {
    const { g } = index(t);
    const { entity, byId } = helpers(g);
    const root = g.nodes.find((n) => n.type === "Folder" && n.name === "");
    assert.ok(root);
    const src = g.nodes.find((n) => n.type === "Folder" && n.name === "src");
    assert.equal(src?.parent_id, root?.id);
    const shapes = g.nodes.find((n) => n.name === "src/shapes.ts");
    const kids = (shapes?.data?.children as string[]).map((id) => byId.get(id)?.data?.qname);
    assert.deepEqual(kids, ["Drawable", "Point", "Color", "Shape", "Circle", "make", "over", "useOver"]);
    const area = entity("src/shapes.ts", "Circle.area");
    assert.equal(area?.parent_id, entity("src/shapes.ts", "Circle")?.id);
    assert.equal(area?.file_id, shapes?.id);
  });

  test("entity kinds, ranges, metrics and flags", (t) => {
    const { g } = index(t);
    const { entity } = helpers(g);
    const kinds = Object.fromEntries(
      [
        "Drawable",
        "Point",
        "Color",
        "Shape",
        "Shape.area",
        "Circle.constructor",
        "Circle.get radius",
        "Circle.handle",
        "useOver",
      ].map((q) => [q, entity("src/shapes.ts", q)?.type]),
    );
    assert.deepEqual(kinds, {
      Drawable: "Interface",
      Point: "Type",
      Color: "Enum",
      Shape: "Class",
      "Shape.area": "Method",
      "Circle.constructor": "Method",
      "Circle.get radius": "Method",
      "Circle.handle": "Method",
      useOver: "Function",
    });
    const helper = entity("src/b.ts", "helper");
    assert.deepEqual(
      { start: helper?.data?.start, end: helper?.data?.end, cc: helper?.data?.cc, exported: helper?.data?.exported },
      { start: 1, end: 1, cc: 3, exported: true },
    );
    assert.equal(entity("src/shapes.ts", "over")?.data?.exported, undefined);
    assert.equal(g.nodes.find((n) => n.name === "test/use.test.ts")?.data?.isTest, true);
    assert.equal(g.nodes.find((n) => n.name === "src/use.ts")?.data?.isTest, false);
    assert.equal(g.nodes.find((n) => n.name === "test/use.test.ts")?.data?.testEntry, true);
    assert.equal(g.nodes.find((n) => n.name === "src/use.ts")?.data?.testEntry, false);
    assert.deepEqual(g.nodes.find((n) => n.name === "src/use.ts")?.data?.external, ["node:fs", "react"]);
    // Overloads: one entity, implementation only.
    assert.equal(g.nodes.filter((n) => n.data?.qname === "over").length, 1);
  });

  test("CommonJS exports and memo-free arrow functions are entities", (t) => {
    const { g } = index(t);
    const { entity } = helpers(g);
    assert.equal(entity("lib/cjs.js", "handler")?.type, "Function");
    assert.equal(entity("lib/cjs.js", "other")?.type, "Function");
    assert.equal(entity("src/view.tsx", "Child")?.type, "Function");
  });

  test("a file with syntax errors is indexed partially and reported", (t) => {
    const { g } = index(t);
    const { entity } = helpers(g);
    assert.ok(entity("broken.ts", "ok"));
    assert.deepEqual(
      g.stats.syntaxErrors.map((e) => e.file),
      ["broken.ts"],
    );
  });
});

describe("buildIndex: resolution", () => {
  test("calls resolve through aliases, namespaces and barrels to the right homonym", (t) => {
    const { g } = index(t);
    const calls = helpers(g).links("Call");
    assert.ok(calls.includes("src/use.ts:main -> src/b.ts:foo"), "aliased import resolves to b.ts");
    assert.ok(calls.includes("src/use.ts:main -> src/a.ts:foo"), "namespace call resolves to a.ts");
    assert.ok(!calls.some((c) => c.startsWith("src/use.ts:main") && c.includes("helper")), "map(helper) is not a call");
  });

  test("callbacks are references; this/super/new/JSX/overloads/CommonJS resolve", (t) => {
    const { g } = index(t);
    const { links } = helpers(g);
    const calls = links("Call");
    assert.ok(links("Reference").includes("src/use.ts:main -> src/b.ts:helper"));
    for (const expected of [
      "src/shapes.ts:Shape.draw -> src/shapes.ts:Shape.area",
      "src/shapes.ts:Circle.constructor -> src/shapes.ts:Shape",
      "src/shapes.ts:make -> src/shapes.ts:Circle",
      "src/shapes.ts:Circle.handle -> src/shapes.ts:Circle.area",
      "src/shapes.ts:useOver -> src/shapes.ts:over",
      "src/view.tsx:Parent -> src/view.tsx:Child",
      "src/view.tsx:Parent -> src/shapes.ts:make",
      "lib/cjs.js:handler -> lib/cjs.js:util",
      "lib/use-cjs.js:go -> lib/cjs.js:handler",
      "test/use.test.ts -> src/use.ts:main",
    ]) {
      assert.ok(calls.includes(expected), expected);
    }
  });

  test("inheritance, implementation and imports", (t) => {
    const { g } = index(t);
    const { links } = helpers(g);
    assert.deepEqual(links("Inheritance"), ["src/shapes.ts:Circle -> src/shapes.ts:Shape"]);
    assert.deepEqual(links("Implementation"), ["src/shapes.ts:Shape -> src/shapes.ts:Drawable"]);
    assert.deepEqual(links("Override"), ["src/shapes.ts:Circle.area -> src/shapes.ts:Shape.area"]);
    assert.deepEqual(links("Import").sort(), [
      "lib/use-cjs.js -> lib/cjs.js",
      "src/index.ts -> src/b.ts",
      "src/use.ts -> src/a.ts",
      "src/use.ts -> src/b.ts",
      "src/use.ts -> src/index.ts",
      "src/view.tsx -> src/shapes.ts",
      "test/use.test.ts -> src/use.ts",
    ]);
    assert.ok(g.stats.externalCalls >= 1, "readFileSync counts as external");
  });

  test("fan-in / fan-out count distinct counterparts over calls and references", (t) => {
    const { g } = index(t);
    const { entity } = helpers(g);
    // this.area() inside Shape resolves to the abstract Shape.area; Circle.area is reached via OVERRIDES.
    assert.equal(entity("src/shapes.ts", "Circle.area")?.data?.fanIn, 1);
    assert.equal(entity("src/shapes.ts", "Shape.area")?.data?.fanIn, 1);
    assert.equal(entity("src/use.ts", "main")?.data?.fanOut, 3);
  });
});

describe("buildIndex: output contract", () => {
  test("deterministic: two runs give byte-identical JSON (modulo timing)", (t) => {
    const { repo } = index(t);
    const strip = (g: BuiltinGraph) => JSON.stringify({ ...g, stats: { ...g.stats, ms: 0 } });
    assert.equal(strip(buildIndex(repo, "fixture")), strip(buildIndex(repo, "fixture")));
  });

  test("ids are stable when code above an entity moves", (t) => {
    const a = index(t).g;
    const shifted = { ...FILES, "src/b.ts": `// header\n\n${FILES["src/b.ts"]}` };
    const b = index(t, shifted).g;
    const id = (g: BuiltinGraph) => helpers(g).entity("src/b.ts", "helper")?.id;
    assert.equal(id(a), id(b));
    assert.equal(id(a), stableId("fixture", "src/b.ts", "Function", "helper", "0"));
  });

  test("no source code in the index; no dangling or duplicate links", (t) => {
    const { g } = index(t);
    const text = JSON.stringify(g);
    assert.ok(!text.includes("return this.r"));
    assert.ok(!text.includes('"content"'));
    const ids = new Set(g.nodes.map((n) => n.id));
    assert.equal(ids.size, g.nodes.length);
    for (const l of g.links) assert.ok(ids.has(l.source_id) && ids.has(l.target_id));
    const keys = g.links.map((l) => `${l.type}|${l.source_id}|${l.target_id}`);
    assert.equal(new Set(keys).size, keys.length);
  });

  test("empty repo: just the root folder", (t) => {
    const { g } = index(t, { "README.md": "x\n" });
    assert.deepEqual(
      g.nodes.map((n) => n.type),
      ["Folder"],
    );
    assert.deepEqual(g.links, []);
  });

  test("tsconfig paths are honored for resolution", (t) => {
    const { g } = index(t, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["lib/*"] } } }),
      "lib/x.ts": "export function x() {}\n",
      "app.ts": 'import { x } from "@lib/x";\nexport function run() { x(); }\n',
    });
    assert.deepEqual(helpers(g).links("Call"), ["app.ts:run -> lib/x.ts:x"]);
  });
});

describe("buildIndex: less common constructs", () => {
  test("computed names, casts, wrappers, class expressions, namespaces, import=require, repeated calls", (t) => {
    const { g } = index(t, {
      "x.ts": [
        'import fs = require("fs");',
        'import local = require("./y");',
        "const key = 'k';",
        "export const obj = { [key]: () => 1, ['lit']: function () { return 2; } };",
        "export const cast = (() => 3) as () => number;",
        "declare function memo<T>(f: T): T;",
        "export const Comp = memo(function Comp() { return 4; });",
        "export const Klass = class { run() { return local.y(); } };",
        "export namespace NS { export function inner() { return 5; } }",
        "export function twice() { NS.inner(); NS.inner(); [1].map(NS.inner); return fs; }",
        "exports.Made = class {};",
        "",
      ].join("\n"),
      "y.ts": "export function y() { return 0; }\n",
    });
    const { entity, links } = helpers(g);
    assert.equal(entity("x.ts", "obj.[key]")?.type, "Method");
    assert.equal(entity("x.ts", "obj.lit")?.type, "Method");
    assert.equal(entity("x.ts", "cast")?.type, "Function");
    assert.equal(entity("x.ts", "Comp")?.type, "Function");
    assert.equal(entity("x.ts", "Klass")?.type, "Class");
    assert.equal(entity("x.ts", "Klass.run")?.type, "Method");
    assert.equal(entity("x.ts", "NS")?.type, "Namespace");
    assert.equal(entity("x.ts", "NS.inner")?.type, "Function");
    assert.equal(entity("x.ts", "Made")?.type, "Class");
    assert.ok(links("Import").includes("x.ts -> y.ts"));
    assert.deepEqual(g.nodes.find((n) => n.name === "x.ts")?.data?.external, ["fs"]);
    assert.ok(links("Call").includes("x.ts:Klass.run -> y.ts:y"));
    const twice = g.links.find(
      (l) =>
        l.type === "Call" &&
        l.source_id === entity("x.ts", "twice")?.id &&
        l.target_id === entity("x.ts", "NS.inner")?.id,
    );
    assert.equal((twice?.data as { count: number }).count, 2);
    // A reference duplicating a call between the same pair is dropped.
    assert.ok(!links("Reference").includes("x.ts:twice -> x.ts:NS.inner"));
  });

  test("CommonJS `module.exports = { … }` / `= name` mark the referenced entities as exported", (t) => {
    const { g } = index(t, {
      "obj.js": [
        "function a() { return 1; }",
        "function b() { return 2; }",
        "class C {}",
        "function hidden() { return 3; }",
        "module.exports = { a, renamed: b, C, inline: () => hidden(), [`k`]: a };",
        "",
      ].join("\n"),
      "single.js": ["function only() { return 1; }", "function not() { return 2; }", "module.exports = only;", ""].join(
        "\n",
      ),
      "chained.js": ["function z() {}", "exports = module.exports = { z };", ""].join("\n"),
      "nested.js": ["function n() {}", "function f() { module.exports = { n }; }", ""].join("\n"),
    });
    const exported = (file: string, q: string) => helpers(g).entity(file, q)?.data?.exported;
    assert.equal(exported("obj.js", "a"), true);
    assert.equal(exported("obj.js", "b"), true);
    assert.equal(exported("obj.js", "C"), true);
    assert.equal(exported("obj.js", "hidden"), undefined);
    assert.equal(exported("single.js", "only"), true);
    assert.equal(exported("single.js", "not"), undefined);
    assert.equal(exported("chained.js", "z"), true);
    // Only top-level assignments count.
    assert.equal(exported("nested.js", "n"), undefined);
  });
});

describe("buildIndex: MayCall for calls on untyped receivers", () => {
  const SERVICE = ["export class Gate {", "  acquire() { return 1; }", "  find() { return 2; }", "}", ""].join("\n");
  const mayCalls = (g: BuiltinGraph) => {
    const { label } = helpers(g);
    return g.links
      .filter((l) => l.type === "MayCall")
      .map((l) => ({ from: label(l.source_id), to: label(l.target_id), ...(l.data as object) }))
      .sort((a, b) => `${a.from} ${a.to}`.localeCompare(`${b.from} ${b.to}`));
  };
  const members = (n: number) => Array.from({ length: n }, (_, i) => `export class C${i} { launch() {} }\n`).join("");
  const caller = "export function run(x) { x.launch(); }\n";

  test("an injected parameter links every candidate, keeping the first line and the count", (t) => {
    const { g } = index(t, {
      "src/gate.ts": SERVICE,
      "src/use.js": "export function run(gate) {\n  gate.acquire();\n  gate?.acquire();\n}\n",
    });
    assert.deepEqual(mayCalls(g), [
      { from: "src/use.js:run", to: "src/gate.ts:Gate.acquire", count: 2, line: 1, candidates: 1 },
    ]);
    assert.equal(g.stats.links.MayCall, 1);
    assert.equal(g.stats.unresolvedCalls, 2, "still counted as unresolved");
    const { entity } = helpers(g);
    assert.equal(entity("src/gate.ts", "Gate.acquire")?.data?.fanIn, 0);
    assert.equal(entity("src/use.js", "run")?.data?.fanOut, 0);
  });

  test("an interface-typed receiver, object-literal methods and class function properties", (t) => {
    const { g } = index(t, {
      "src/impl.ts": [
        "export const reader = { lookup() { return 1; }, locate: () => 2 };",
        "export class Disk { probe = () => 3; }",
        "",
      ].join("\n"),
      "src/use.ts": [
        "interface Reader { lookup(): number; locate(): number; probe(): number }",
        "export function run(r: Reader) { r.lookup(); r.locate(); r.probe(); }",
        "",
      ].join("\n"),
    });
    assert.deepEqual(
      mayCalls(g).map((l) => l.to),
      ["src/impl.ts:Disk.probe", "src/impl.ts:reader.locate", "src/impl.ts:reader.lookup"],
    );
  });

  test("no link for a standard name, `new`, a computed access or a plain call", (t) => {
    const { g } = index(t, {
      "src/gate.ts": SERVICE,
      "src/use.js": 'export function run(x, f) { x.find(); new x.acquire(); x["acquire"](); f(); }\n',
    });
    assert.deepEqual(mayCalls(g), []);
    assert.equal(g.stats.unresolvedCalls, 3, "the computed access is not counted at all");
  });

  test("8 candidates are linked, 9 are not", (t) => {
    const eight = index(t, { "src/c.ts": members(8), "src/use.js": caller }).g;
    assert.equal(mayCalls(eight).length, 8);
    assert.ok(mayCalls(eight).every((l) => "candidates" in l && l.candidates === 8));
    assert.deepEqual(mayCalls(index(t, { "src/c.ts": members(9), "src/use.js": caller }).g), []);
  });

  const marks = (g: BuiltinGraph) => {
    const { label } = helpers(g);
    return g.nodes
      .filter((n) => n.data?.inference !== undefined)
      .map((n) => `${label(n.id)} ${n.data?.inference}`)
      .sort();
  };

  test("a method whose calls are skipped for its name is marked common-name; one nobody calls is not", (t) => {
    const src = "export class Cache { get() {} set() {} launch() {} }\n";
    const { g } = index(t, { "src/c.ts": src, "src/use.js": "export function run(x) { x.get(); x.launch(); }\n" });
    assert.deepEqual(marks(g), ["src/c.ts:Cache.get common-name"]);
  });

  test("9 candidates mark every one many-candidates, 8 mark none; a common name stays common-name", (t) => {
    assert.deepEqual(marks(index(t, { "src/c.ts": members(8), "src/use.js": caller }).g), []);
    assert.deepEqual(
      marks(index(t, { "src/c.ts": members(9), "src/use.js": caller }).g),
      Array.from({ length: 9 }, (_, i) => `src/c.ts:C${i}.launch many-candidates`),
    );
    const gets = Array.from({ length: 9 }, (_, i) => `export class C${i} { get() {} }\n`).join("");
    const g = index(t, { "src/c.ts": gets, "src/use.js": "export function run(x) { x.get(); }\n" }).g;
    assert.deepEqual(new Set(g.nodes.map((n) => n.data?.inference).filter(Boolean)), new Set(["common-name"]));
  });

  test("no mark without a skipped call: resolved, external, `new`, computed; test-file methods are never marked", (t) => {
    const { g } = index(t, {
      "src/c.ts": "export class Cache { get() {} run() { this.get(); } }\n",
      "test/fake.ts": "export class Fake { set() {} }\n",
      "src/use.js": 'import y from "pkg";\nexport function run(x) { y.get(); new x.get(); x["get"](); x.set(); }\n',
    });
    assert.deepEqual(marks(g), []);
  });

  test("members declared in test files are not candidates, but test callers are linked", (t) => {
    const { g } = index(t, {
      "test/fake.ts": "export class Fake { launch() {} }\n",
      "src/use.js": caller,
    });
    assert.deepEqual(mayCalls(g), []);
    const fromTest = index(t, { "src/c.ts": members(1), "test/a.test.js": "export function go(x) { x.launch(); }\n" });
    assert.deepEqual(
      mayCalls(fromTest.g).map((l) => l.from),
      ["test/a.test.js:go"],
    );
  });

  test("a resolved call is only a Call; external receivers get nothing", (t) => {
    const { g } = index(t, {
      "src/gate.ts": SERVICE,
      "src/use.ts": [
        'import { Gate } from "./gate";',
        'import pkg from "pkg";',
        "export function run(x) { new Gate().acquire(); x.acquire(); pkg.acquire(); pkg.a.acquire(); }",
        "",
      ].join("\n"),
    });
    assert.deepEqual(mayCalls(g), [], "the Call between the same pair wins");
    assert.ok(helpers(g).links("Call").includes("src/use.ts:run -> src/gate.ts:Gate.acquire"));
    assert.equal(g.stats.externalCalls, 2);
  });

  test("the output does not depend on the order of the input files", (t) => {
    const { repo } = index(t, { "src/c.ts": members(2), "src/d.ts": members(2), "src/use.js": caller });
    const input = walkSources(repo);
    const strip = (g: BuiltinGraph) => JSON.stringify([g.links, g.stats.links]);
    const reversed = { ...input, files: [...input.files].reverse() };
    assert.equal(strip(buildIndexFrom(repo, "fixture", input)), strip(buildIndexFrom(repo, "fixture", reversed)));
  });
});

describe("helpers", () => {
  test("isTestEntry: only *.test.* / *.spec.* and __tests__/ files run", () => {
    for (const p of ["a.test.tsx", "x/b.spec.js", "src/__tests__/a.ts"]) assert.ok(isTestEntry(p), p);
    for (const p of ["test/a.ts", "test/helpers.ts", "e2e/flow.ts", "src/a.ts"]) assert.ok(!isTestEntry(p), p);
  });

  test("without any *.test.* file every test file is an entry", (t) => {
    const repo = tempDir(t);
    writeFiles(repo, { "src/a.js": "exports.a = 1;\n", "test/foo.js": "require('../src/a');\n", "test/h.js": "" });
    const g = buildIndex(repo, "fixture");
    const flag = (n: string) => g.nodes.find((x) => x.name === n)?.data;
    assert.deepEqual(
      [flag("test/foo.js")?.testEntry, flag("test/h.js")?.testEntry, flag("src/a.js")?.testEntry],
      [true, true, false],
    );
  });

  test("isTestPath", () => {
    for (const p of ["test/a.ts", "src/__tests__/a.ts", "a.test.tsx", "x/b.spec.js", "e2e/flow.ts"])
      assert.ok(isTestPath(p), p);
    for (const p of ["src/a.ts", "src/testing.ts", "latest/a.ts"]) assert.ok(!isTestPath(p), p);
  });

  test("packageName", () => {
    assert.equal(packageName("react"), "react");
    assert.equal(packageName("react-dom/client"), "react-dom");
    assert.equal(packageName("@scope/pkg/deep"), "@scope/pkg");
    assert.equal(packageName("node:fs"), "node:fs");
  });

  test("cyclomatic counts branches, includes anonymous callbacks, excludes nested entities", () => {
    const src = [
      "function f(a, b) {",
      "  if (a) { return 1; } else if (b) { return 2; }",
      "  for (const x of a) { while (x) {} }",
      "  try {} catch {}",
      "  [1].forEach(() => { if (b) {} });",
      "  const inner = () => { if (a) {} if (b) {} };",
      "  return a ?? (b || 3);",
      "}",
    ].join("\n");
    const sf = ts.createSourceFile("f.ts", src, ts.ScriptTarget.ESNext, true);
    const fn = sf.statements[0] as ts.FunctionDeclaration;
    // 1 + if + else-if + for-of + while + catch + callback-if + ?? + || = 9 (inner's two ifs excluded)
    assert.equal(cyclomatic(fn.body), 9);
    assert.equal(cyclomatic(undefined), 1);
  });
});

describe("buildIndexFrom: in-memory IndexFs", () => {
  const VROOT = "/virtual/repo";
  const ROOT = VROOT;
  function memFs(files: Record<string, string>, ROOT = VROOT) {
    const abs = new Map(Object.entries(files).map(([rel, text]) => [join(ROOT, rel), text]));
    const dirs = new Set<string>();
    for (const p of abs.keys()) for (let d = dirname(p); !dirs.has(d) && d !== "/"; d = dirname(d)) dirs.add(d);
    const reads: string[] = [];
    const fs: IndexFs = {
      fileExists: (p) => abs.has(p),
      readFile: (p) => {
        reads.push(p);
        return abs.get(p);
      },
      directoryExists: (p) => dirs.has(p),
      getDirectories: (p) => [...dirs].filter((d) => dirname(d) === p).map((d) => d.slice(p.length + 1)),
      realpath: (p) => p,
    };
    const input = (rels = Object.keys(files).filter((r) => r.endsWith(".ts"))) => ({
      files: rels.sort().map((rel) => ({ rel, abs: join(ROOT, rel), size: 1, mtimeMs: 0 })),
      skipped: [],
      fs,
    });
    return { fs, reads, input };
  }

  test("normal path: buildIndex equals buildIndexFrom(walkSources)", (t) => {
    const { repo } = index(t);
    const strip = (g: BuiltinGraph) => JSON.stringify({ ...g, stats: { ...g.stats, ms: 0 } });
    assert.equal(strip(buildIndex(repo, "fixture")), strip(buildIndexFrom(repo, "fixture", walkSources(repo))));
  });

  test("a file on disk but absent from fs is invisible", (t) => {
    const repo = join(tempDir(t), "repo");
    const a = 'import { extra } from "./extra";\nexport function run() { extra(); }\n';
    writeFiles(repo, { "extra.ts": "export function extra() {}\n", "a.ts": a });
    const fs = memFs({ "a.ts": a }, repo);
    const g = buildIndexFrom(repo, "mem", fs.input());
    assert.deepEqual(
      g.nodes.filter((n) => n.type === "File").map((n) => n.name),
      ["a.ts"],
    );
    assert.equal(g.stats.unresolvedImports, 1);
    assert.deepEqual(helpers(g).links("Call"), []);
  });

  test("tsconfig paths come from fs", () => {
    const fs = memFs({
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["lib/*"] } } }),
      "lib/x.ts": "export function x() {}\n",
      "app.ts": 'import { x } from "@lib/x";\nexport function run() { x(); }\n',
    });
    const g = buildIndexFrom(ROOT, "mem", fs.input());
    assert.deepEqual(helpers(g).links("Call"), ["app.ts:run -> lib/x.ts:x"]);
  });

  test("an unreadable tsconfig falls back to defaults", () => {
    const fs = memFs({ "tsconfig.json": "{ not json", "a.ts": "export function a() {}\n" });
    const g = buildIndexFrom(ROOT, "mem", fs.input(["a.ts"]));
    assert.equal(g.stats.files, 1);
  });

  test("getSourceFile reads through host.readFile (and the file sha hashes that text)", () => {
    const fs = memFs({ "a.ts": "export function a() {}\n" });
    const g = buildIndexFrom(ROOT, "mem", fs.input());
    assert.ok(fs.reads.includes(join(ROOT, "a.ts")));
    const file = g.nodes.find((n) => n.type === "File");
    assert.equal(file?.data?.sha, createHash("sha256").update("export function a() {}\n").digest("hex").slice(0, 16));
  });
});
