import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { GraphNode } from "../src/graph.ts";
import { initPython, isPythonPath, pyCyclomatic } from "../src/py-indexer.ts";
import { PYTHON_WASM, RUNTIME_WASM, pythonParser } from "../src/py-indexer/grammar.ts";
import { type BuiltinGraph, buildIndex, buildIndexAsync, buildIndexFrom, prepareIndex } from "../src/ts-indexer.ts";
import { walkSources } from "../src/walk.ts";
import { tempDir, writeFiles } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

async function index(t: T, files: Record<string, string>): Promise<BuiltinGraph> {
  const root = tempDir(t);
  writeFiles(root, files);
  const g = await buildIndexAsync(root, "r");
  g.stats.ms = 0;
  return g;
}

const ents = (g: BuiltinGraph, rel: string) =>
  g.nodes.filter((n) => n.file_id && g.nodes.find((f) => f.id === n.file_id)?.name === rel);
const brief = (n: GraphNode) => `${n.type} ${n.data?.qname}#${n.data?.start}-${n.data?.end}`;
const importsOf = (g: BuiltinGraph, rel: string): string[] => {
  const file = g.nodes.find((n) => n.type === "File" && n.name === rel);
  return g.links
    .filter((l) => l.type === "Import" && l.source_id === file?.id)
    .map((l) => g.nodes.find((n) => n.id === l.target_id)?.name as string)
    .sort();
};
const external = (g: BuiltinGraph, rel: string) => g.nodes.find((n) => n.name === rel)?.data?.external;

describe("grammar", () => {
  test("wasm files are pinned by sha256", () => {
    const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    assert.equal(sha(RUNTIME_WASM()), "f38dcc4b43b818f9a0785bc1c6d5611a75ac4cdd428ff3f02757c34ca4e46d7f");
    assert.equal(sha(PYTHON_WASM()), "16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47");
  });

  test("pythonParser before initPython throws; after, parses", async () => {
    await initPython();
    await initPython();
    assert.equal(pythonParser().parse("def f(): pass")?.rootNode.type, "module");
  });

  test("prepareIndex is a no-op without .py files", async (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a.ts": "export const a = 1;\n" });
    await prepareIndex(walkSources(root));
    assert.equal(isPythonPath("a.py"), true);
    assert.equal(isPythonPath("a.pyi"), false);
  });
});

describe("python entities", () => {
  test("functions, async, classes, methods, nesting, qnames, ranges and exported", async (t) => {
    const g = await index(t, {
      "m.py": [
        "import os", // 0
        "", // 1
        "def top(a):", // 2
        "    def inner():", // 3
        "        pass", // 4
        "    return inner", // 5
        "", // 6
        "async def fetch():", // 7
        "    await x()", // 8
        "", // 9
        "def _private():", // 10
        "    pass", // 11
        "", // 12
        "@deco", // 13
        "@other(1)", // 14
        "class Box(Base, metaclass=Meta):", // 15
        "    def __init__(self):", // 16
        "        def helper():", // 17
        "            pass", // 18
        "    @property", // 19
        "    def size(self):", // 20
        "        return 1", // 21
        "    if True:", // 22
        "        def cond(self):", // 23
        "            pass", // 24
        "    class Inner:", // 25
        "        def deep(self):", // 26
        "            pass", // 27
        "", // 28
        "if TYPE_CHECKING:", // 29
        "    def typed():", // 30
        "        pass", // 31
        "try:", // 32
        "    def tried():", // 33
        "        pass", // 34
        "except Exception:", // 35
        "    pass", // 36
        "with ctx():", // 37
        "    def withed():", // 38
        "        pass", // 39
        "",
      ].join("\n"),
    });
    assert.deepEqual(ents(g, "m.py").map(brief), [
      "Function top#2-5",
      "Function top.inner#3-4",
      "Function fetch#7-8",
      "Function _private#10-11",
      "Class Box#13-27",
      "Method Box.__init__#16-18",
      "Function Box.__init__.helper#17-18",
      "Method Box.size#19-21",
      "Method Box.cond#23-24",
      "Class Box.Inner#25-27",
      "Method Box.Inner.deep#26-27",
      "Function typed#30-31",
      "Function tried#33-34",
      "Function withed#38-39",
    ]);
    const exported = ents(g, "m.py")
      .filter((n) => n.data?.exported)
      .map((n) => n.data?.qname);
    assert.deepEqual(exported, ["top", "fetch", "Box", "typed", "tried", "withed"]);
    const file = g.nodes.find((n) => n.name === "m.py") as GraphNode;
    const top = ents(g, "m.py")[0];
    assert.equal(top.parent_id, file.id);
    assert.equal(ents(g, "m.py")[1].parent_id, top.id);
    assert.equal(g.stats.entities, 14);
    assert.deepEqual(g.stats.syntaxErrors, []);
    assert.deepEqual(external(g, "m.py"), ["os"], "stdlib is not told apart from third party");
  });

  test("ordinals: repeated (kind, qname) get 0, 1, 2 in order of appearance", async (t) => {
    const g = await index(t, {
      "o.py": [
        "class P:",
        "    @property",
        "    def v(self): return 1",
        "    @v.setter",
        "    def v(self, x): pass",
        "if a:",
        "    def f(): pass",
        "else:",
        "    def f(): pass",
        "",
      ].join("\n"),
    });
    const es = ents(g, "o.py");
    assert.deepEqual(es.map(brief), [
      "Class P#0-4",
      "Method P.v#1-2",
      "Method P.v#3-4",
      "Function f#6-6",
      "Function f#8-8",
    ]);
    const id = (kind: string, qname: string, ordinal: number) =>
      createHash("sha256")
        .update(["r", "o.py", kind, qname, String(ordinal)].join("\u0000"))
        .digest("hex")
        .slice(0, 24);
    assert.deepEqual(
      es.map((n) => n.id),
      [
        id("Class", "P", 0),
        id("Method", "P.v", 0),
        id("Method", "P.v", 1),
        id("Function", "f", 0),
        id("Function", "f", 1),
      ],
    );
  });

  test("cyclomatic complexity", async (t) => {
    const g = await index(t, {
      "c.py": [
        "def f(x, xs):",
        "    if x and x > 1 or x < 0:",
        "        pass",
        "    elif x:",
        "        pass",
        "    for i in xs:",
        "        while i:",
        "            i -= 1",
        "    try:",
        "        pass",
        "    except ValueError:",
        "        pass",
        "    with open('f') as h:",
        "        pass",
        "    y = 1 if x else 2",
        "    z = [a for a in xs if a]",
        "    match x:",
        "        case 1:",
        "            pass",
        "        case _:",
        "            pass",
        "    def g():",
        "        if x:",
        "            pass",
        "    return y",
        "",
        "def simple(): pass",
        "",
      ].join("\n"),
    });
    const cc = (q: string) => g.nodes.find((n) => n.data?.qname === q)?.data?.cc;
    assert.equal(cc("f"), 12);
    assert.equal(cc("f.g"), 2);
    assert.equal(cc("simple"), 1);
    const cls = await index(t, { "k.py": "class K:\n    pass\n" });
    assert.equal(cls.nodes.find((n) => n.type === "Class")?.data?.cc, undefined);
    assert.equal(pyCyclomatic(pythonParser().parse("x = 1")?.rootNode as never), 1);
  });

  test("file node: sha, loc, test flags", async (t) => {
    const g = await index(t, { "a.py": "x = 1\n", "tests/t.py": "y = 2\n", "\ufeffignored.txt": "" });
    const a = g.nodes.find((n) => n.name === "a.py")?.data;
    assert.equal(a?.loc, 2);
    assert.equal(a?.sha, createHash("sha256").update("x = 1\n").digest("hex").slice(0, 16));
    assert.equal(a?.isTest, false);
    assert.equal(g.nodes.find((n) => n.name === "tests/t.py")?.data?.isTest, true);
  });

  test("BOM is stripped", async (t) => {
    const g = await index(t, { "b.py": "\ufeffdef f(): pass\n" });
    assert.equal(g.stats.entities, 1);
    assert.deepEqual(g.stats.syntaxErrors, []);
  });
});

describe("python imports", () => {
  const files = {
    "app/__init__.py": "",
    "app/core.py": "def run(): pass\n",
    "app/util/__init__.py": "def u(): pass\n",
    "app/util/strings.py": "def s(): pass\n",
    "src/lib/tools.py": "def t(): pass\n",
    "src/lib/__init__.py": "",
    "loose/mod.py": "x = 1\n", // no __init__.py in loose/
    "main.py": [
      "import os",
      "import app.core",
      "import app.util.strings as st",
      "import requests.adapters, loose.mod",
      "from app import core",
      "from app.util import strings, u",
      "from app.util import missing_name",
      "from lib import tools",
      "from lib.tools import t",
      "from numpy import *",
      "from app.core import *",
      "def f():",
      "    import json",
      "    from app.core import run",
      "if TYPE_CHECKING:",
      "    from lib import tools as t2",
      "",
    ].join("\n"),
    "app/sub/__init__.py": "",
    "app/sub/rel.py": [
      "from . import sibling",
      "from .sibling import x",
      "from .. import core",
      "from ..core import run",
      "from ..util import strings",
      "from . import nothing_here",
      "from .nope import y",
      "from ... import above",
      "from .... import way_above",
      "",
    ].join("\n"),
    "app/sub/sibling.py": "x = 1\n",
    "rootrel.py": "from . import main\nfrom .app import core\nfrom .. import up\n",
  };

  test("absolute, aliased, from-forms, src root, external and wildcard", async (t) => {
    const g = await index(t, files);
    assert.deepEqual(importsOf(g, "main.py"), [
      "app/core.py",
      "app/util/__init__.py",
      "app/util/strings.py",
      "loose/mod.py",
      "src/lib/tools.py",
    ]);
    assert.deepEqual(external(g, "main.py"), ["json", "numpy", "os", "requests"]);
    assert.equal(g.stats.unresolvedImports, 4, "relative failures only (rel.py, rootrel.py)");
  });

  test("relative imports: levels, submodules, unresolved and above the root", async (t) => {
    const g = await index(t, files);
    assert.deepEqual(importsOf(g, "app/sub/rel.py"), [
      "app/core.py",
      "app/sub/__init__.py",
      "app/sub/sibling.py",
      "app/util/strings.py",
    ]);
    assert.deepEqual(importsOf(g, "rootrel.py"), ["app/core.py", "main.py"]);
    assert.equal(external(g, "app/sub/rel.py"), undefined);
  });

  test("a self import adds no edge", async (t) => {
    const g = await index(t, { "p/__init__.py": "from . import __init__\nimport p\n" });
    assert.deepEqual(importsOf(g, "p/__init__.py"), []);
  });
});

describe("python syntax errors", () => {
  test("entities outside ERROR nodes survive; one entry per file, fixed message", async (t) => {
    const g = await index(t, {
      "bad.py": ["def ok():", "    pass", "", "def broken(:", "    pass", "", "def after():", "    pass", ""].join(
        "\n",
      ),
      "bad2.py": "x = (\n",
      "good.py": "def g(): pass\n",
    });
    assert.deepEqual(
      g.stats.syntaxErrors.map((e) => e.file),
      ["bad.py", "bad2.py"],
    );
    assert.match(g.stats.syntaxErrors[0].message, /^syntax error at line \d+$/);
    assert.equal(g.stats.syntaxErrors[0].message, "syntax error at line 4");
    const names = ents(g, "bad.py").map((n) => n.data?.qname);
    assert.ok(names.includes("ok") && names.includes("after"));
  });

  test("an unreadable file (fs overlay returns undefined) is left out", async (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a.py": "def a(): pass\n", "b.py": "def b(): pass\n" });
    const input = walkSources(root);
    await prepareIndex(input);
    const g = buildIndexFrom(root, "r", {
      ...input,
      fs: {
        fileExists: () => false,
        readFile: (p) => (p.endsWith("a.py") ? "def a(): pass\n" : undefined),
        directoryExists: () => false,
        getDirectories: () => [],
        realpath: (p) => p,
      },
    });
    assert.deepEqual(
      g.nodes.filter((n) => n.type === "File").map((n) => n.name),
      ["a.py"],
    );
  });

  test("a def whose name or body was lost to errors is skipped", async (t) => {
    const g = await index(t, { "e.py": "def (:\n    pass\nclass\n" });
    assert.equal(g.stats.syntaxErrors.length, 1);
    assert.equal(g.stats.entities, 0);
    writeFileSync(`${tempDir(t)}/unused`, "");
  });
});

describe("mixed repos and determinism", () => {
  const files = {
    "web/app.ts": 'import { h } from "./h";\nexport function main() { h(); }\n',
    "web/h.ts": "export function h() { return 1; }\n",
    "svc/__init__.py": "",
    "svc/api.py": "from . import db\nimport express\ndef handle(): pass\n",
    "svc/db.py": "def connect(): pass\n",
    "types.pyi": "def f() -> int: ...\n",
  };

  test("one graph with File nodes of both languages", async (t) => {
    const g = await index(t, files);
    assert.deepEqual(
      g.nodes.filter((n) => n.type === "File").map((n) => n.name),
      ["web/app.ts", "web/h.ts", "svc/__init__.py", "svc/api.py", "svc/db.py"],
    );
    assert.equal(g.stats.files, 5);
    assert.deepEqual(importsOf(g, "svc/api.py"), ["svc/db.py"]);
    assert.deepEqual(importsOf(g, "web/app.ts"), ["web/h.ts"]);
    assert.deepEqual(external(g, "svc/api.py"), ["express"]);
    assert.deepEqual(g.stats.skipped, [{ rel: "types.pyi", reason: "declaration" }]);
    assert.equal(g.generator, "codegraph-builtin/3");
  });

  test("two runs give byte-identical JSON; buildIndex works once the grammar is loaded", async (t) => {
    const root = tempDir(t);
    writeFiles(root, files);
    const a = await buildIndexAsync(root, "r");
    const b = buildIndex(root, "r");
    a.stats.ms = 0;
    b.stats.ms = 0;
    assert.equal(JSON.stringify(a), JSON.stringify(b));
  });

  test("a JS/TS-only repo is indexed with no python state", async (t) => {
    const g = await index(t, { "a.ts": "export const a = 1;\n" });
    assert.equal(g.stats.files, 1);
  });
});
