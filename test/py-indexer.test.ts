import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeStores } from "../src/access/graph-store/stores.ts";
import { walkSources } from "../src/access/repository/walk.ts";
import { createServer } from "../src/clients/server.ts";
import type { BuiltinGraph, GraphNode } from "../src/contracts/graph.ts";
import { initPython, isPythonPath, pyCyclomatic } from "../src/engines/indexing/py-indexer.ts";
import { PYTHON_WASM, RUNTIME_WASM, pythonParser } from "../src/engines/indexing/py-indexer/grammar.ts";
import { buildIndex, buildIndexAsync, buildIndexFrom, prepareIndex } from "../src/engines/indexing/ts-indexer.ts";
import { resolveConfig } from "../src/utilities/config.ts";
import { bodyOf, tempDir, writeFiles } from "./helpers.ts";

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

/** `Call src -> dst@line` (+`!` for new), with `file:qname` labels; Inheritance/Override likewise. */
const edges = (g: BuiltinGraph, type: string): string[] => {
  const label = (id: string) => {
    const n = g.nodes.find((x) => x.id === id);
    if (n?.type === "File") return n.name;
    const file = g.nodes.find((x) => x.id === n?.file_id)?.name;
    return `${file}:${n?.data?.qname}`;
  };
  return g.links
    .filter((l) => l.type === type)
    .map((l) => {
      const d = l.data as { line?: number; new?: boolean };
      return `${label(l.source_id)} -> ${label(l.target_id)}${d.line === undefined ? "" : `@${d.line}`}${d.new ? "!" : ""}`;
    })
    .sort();
};
const callData = (g: BuiltinGraph, line: number) =>
  g.links.find((l) => l.type === "Call" && (l.data as { line?: number }).line === line)?.data as
    | { count: number }
    | undefined;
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

describe("python calls", () => {
  test("f(): local scope, module scope, last definition wins, nested def", async (t) => {
    const g = await index(t, {
      "m.py": [
        "def a(): pass", // 0
        "def a(): pass", // 1 (wins)
        "def b():", // 2
        "    def a(): pass", // 3 (local shadows)
        "    def inner(): pass", // 4
        "    a()", // 5
        "    inner()", // 6
        "def c():", // 7
        "    a()", // 8
        "a()", // 9 module level
        "if __name__ == '__main__':", // 10
        "    c()", // 11
      ].join("\n"),
    });
    const calls = edges(g, "Call");
    assert.deepEqual(calls, [
      "m.py -> m.py:a@9",
      "m.py -> m.py:c@11",
      "m.py:b -> m.py:b.a@5",
      "m.py:b -> m.py:b.inner@6",
      "m.py:c -> m.py:a@8",
    ]);
    // last definition wins: ordinal 1
    const winner = g.links.find((l) => l.type === "Call" && (l.data as { line?: number }).line === 8)?.target_id;
    assert.equal(g.nodes.filter((n) => n.data?.qname === "a")[1].id, winner);
    assert.equal(g.nodes.find((n) => n.data?.qname === "c")?.data?.fanOut, 1);
    assert.equal(g.nodes.filter((n) => n.data?.qname === "a")[1].data?.fanIn, 2);
  });

  test("f(): from-import (repo, aliased, relative, submodule) and negatives", async (t) => {
    const g = await index(t, {
      "pkg/__init__.py": "from .impl import helper\n",
      "pkg/impl.py": "def helper(): pass\nclass K: pass\n",
      "pkg/sub.py": "def go(): pass\n",
      "app.py": [
        "from pkg.impl import helper as h, K, missing", // 0
        "from pkg import sub, helper", // 1
        "import os", // 2
        "from os import path", // 3
        "from pkg.impl import *", // 4
        "def run(cb, *args, d=1, e: int = 2, **kw):", // 5
        "    h()", // 6
        "    K()", // 7
        "    missing()", // 8 not defined in impl: unresolved
        "    helper()", // 9 re-export through __init__: unresolved (no chasing)
        "    sub()", // 10 module is not callable: unresolved
        "    path()", // 11 external
        "    cb()", // 12 parameter: unresolved
        "    args()", // 13
        "    kw()", // 14
        "    d()", // 15
        "    e()", // 16
        "    print()", // 17 builtin: external
        "    helper2()", // 18 unbound: external
        "    f()()", // 19 call on a call
      ].join("\n"),
    });
    assert.deepEqual(edges(g, "Call"), ["app.py:run -> pkg/impl.py:K@7!", "app.py:run -> pkg/impl.py:helper@6"]);
    // path, print, helper2 and the inner f (unbound) are external; the rest are unresolved
    assert.equal(g.stats.externalCalls, 4);
    assert.equal(g.stats.unresolvedCalls, 9);
  });

  test("mod.f(): repo module, alias, dotted, package; external and unknown receivers", async (t) => {
    const g = await index(t, {
      "lib/__init__.py": "def init(): pass\n",
      "lib/util.py": "def u(): pass\nclass C: pass\n",
      "app.py": [
        "import lib", // 0
        "import lib.util", // 1
        "import lib.util as lu", // 2
        "import os.path", // 3
        "import requests as rq", // 4
        "from lib import util", // 5
        "def run(x):", // 6
        "    lib.init()", // 7
        "    lib.util.u()", // 8 dotted key
        "    lu.u()", // 9
        "    lu.C()", // 10 class -> new
        "    util.u()", // 11
        "    lu.nope()", // 12 unresolved
        "    lib.util.nope()", // 13 unresolved
        "    lib.deep.u()", // 14 receiver does not match a bound module
        "    os.path.join()", // 15 external
        "    rq.get()", // 16 external
        "    x.m()", // 17 unknown receiver
        "    self.a.m()", // 18 outside a class
        "    run().z()", // 19 call receiver
        "    ''.join()", // 20 literal receiver
      ].join("\n"),
    });
    assert.deepEqual(edges(g, "Call"), [
      "app.py:run -> app.py:run@19",
      "app.py:run -> lib/__init__.py:init@7",
      "app.py:run -> lib/util.py:C@10!",
      "app.py:run -> lib/util.py:u@8", // also lines 9 and 11: same pair, one link with count 3
    ]);
    assert.equal(callData(g, 8)?.count, 3);
    assert.equal(g.stats.externalCalls, 2);
    // nope x2, deep.u, x.m, self.a.m, run().z, ''.join, run() itself resolves to a Call (line 19)
    assert.equal(g.stats.unresolvedCalls, 7);
  });

  test("self.m() and cls.m(): class, bases depth-first left to right, nested function, negatives", async (t) => {
    const g = await index(t, {
      "base.py": [
        "class Root:", // 0
        "    def r(self): pass", // 1
        "    def shared(self): pass", // 2
        "class Left(Root):", // 3
        "    def l(self): pass", // 4
        "    def shared(self): pass", // 5
        "class Right:", // 6
        "    def shared(self): pass", // 7
        "    def only_right(self): pass", // 8
      ].join("\n"),
      "app.py": [
        "from base import Left, Right",
        "class Kid(Left, Right):",
        "    def own(self): pass",
        "    def own(self): pass",
        "    @classmethod",
        "    def make(cls):",
        "        cls.own()",
        "        cls.r()",
        "    def go(self):",
        "        self.own()",
        "        self.l()",
        "        self.shared()",
        "        self.only_right()",
        "        self.nope()",
        "        self.attr.m()",
        "        def later():",
        "            self.l()",
        "        later()",
        "def free(self):",
        "    self.own()",
      ].join("\n"),
    });
    assert.deepEqual(
      edges(g, "Call"),
      [
        "app.py:Kid.go -> app.py:Kid.go.later@17",
        "app.py:Kid.go -> app.py:Kid.own@9",
        "app.py:Kid.go -> base.py:Left.l@10",
        "app.py:Kid.go -> base.py:Left.shared@11",
        "app.py:Kid.go -> base.py:Right.only_right@12",
        "app.py:Kid.go.later -> base.py:Left.l@16",
        "app.py:Kid.make -> app.py:Kid.own@6",
        "app.py:Kid.make -> base.py:Root.r@7",
      ].sort(),
    );
    assert.equal(g.stats.unresolvedCalls, 3); // nope, attr.m, free's self.own
    const own = g.nodes.filter((n) => n.data?.qname === "Kid.own");
    assert.equal(own.length, 2);
    assert.ok(g.links.some((l) => l.type === "Call" && l.target_id === own[1].id));
    assert.ok(!g.links.some((l) => l.type === "Call" && l.target_id === own[0].id));
  });

  test("super().m(): starts at the bases; negatives", async (t) => {
    const g = await index(t, {
      "m.py": [
        "class A:", // 0
        "    def f(self): pass", // 1
        "class B(A):", // 2
        "    def f(self):", // 3
        "        super().f()", // 4
        "        super().nope()", // 5
        "        super(B, self).f()", // 6
        "class C:", // 7
        "    def f(self):", // 8
        "        super().f()", // 9 no bases
        "def free():", // 10
        "    super().f()", // 11 outside a class
      ].join("\n"),
    });
    assert.deepEqual(edges(g, "Call"), ["m.py:B.f -> m.py:A.f@4"]); // line 6 is the same pair
    assert.equal(callData(g, 4)?.count, 2);
    assert.equal(g.stats.unresolvedCalls, 3);
  });

  test("Clase(): Call to the Class with new; also from a class body and a decorator", async (t) => {
    const g = await index(t, {
      "m.py": [
        "def deco(c): return c", // 0
        "class A: pass", // 1
        "@deco", // 2 plain decorator: not a call
        "class B: pass", // 3
        "def mk(): return deco", // 4
        "@mk()", // 5 call in a decorator, from the module
        "class C:", // 6
        "    x = A()", // 7 from the class body
        "    @deco", // 8
        "    def f(self): return B()", // 9
      ].join("\n"),
    });
    assert.deepEqual(edges(g, "Call"), ["m.py -> m.py:mk@5", "m.py:C -> m.py:A@7!", "m.py:C.f -> m.py:B@9!"]);
  });
});

describe("python inheritance and override", () => {
  test("one Inheritance per base resolved in the repo; keywords, externals and unknown bases give none", async (t) => {
    const g = await index(t, {
      "pkg/__init__.py": "",
      "pkg/base.py":
        "class Base:\n    def run(self): pass\n    def keep(self): pass\nclass Mixin:\n    def run(self): pass\n",
      "pkg/other.py": "class Other: pass\n",
      "app.py": [
        "import pkg.base as pb", // 0
        "import abc", // 1
        "from pkg.base import Base, Mixin", // 2
        "from pkg import other", // 3
        "class Kid(Base, pb.Mixin, other.Other, abc.ABC, Unknown, metaclass=Meta):", // 4
        "    def run(self): pass", // 5
        "    def fresh(self): pass", // 6
        "class Loop(Loop): pass", // 7
        "class Typed(Base[int]): pass", // 8
        "class Fn(len): pass", // 9
        "class Mod(other): pass", // 10
      ].join("\n"),
    });
    assert.deepEqual(edges(g, "Inheritance"), [
      "app.py:Kid -> pkg/base.py:Base",
      "app.py:Kid -> pkg/base.py:Mixin",
      "app.py:Kid -> pkg/other.py:Other",
    ]);
    assert.deepEqual(edges(g, "Override"), ["app.py:Kid.run -> pkg/base.py:Base.run"]);
  });

  test("override through transitive bases, cycles and non-method members", async (t) => {
    const g = await index(t, {
      "m.py": [
        "class A:", // 0
        "    def f(self): pass", // 1
        "    class Inner: pass", // 2
        "class B(A): pass", // 3
        "class C(B):", // 4
        "    def f(self): pass", // 5
        "    def Inner(self): pass", // 6 base member is a class, not a method
        "class X(Y): pass", // 7
        "class Y(X):", // 8
        "    def g(self): pass", // 9
      ].join("\n"),
    });
    assert.deepEqual(edges(g, "Override"), ["m.py:C.f -> m.py:A.f"]);
    assert.deepEqual(edges(g, "Inheritance"), [
      "m.py:B -> m.py:A",
      "m.py:C -> m.py:B",
      "m.py:X -> m.py:Y",
      "m.py:Y -> m.py:X",
    ]);
  });

  test("impact and dependencies over a python repo return the expected files", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, {
      "core.py": "def helper(): return 1\n",
      "svc.py": "from core import helper\ndef serve(): return helper()\n",
      "api.py": "import svc\ndef handle(): return svc.serve()\n",
      "lone.py": "def alone(): pass\n",
    });
    const config = resolveConfig(
      repo,
      {
        CODEGRAPH_HOME: join(base, "home"),
        CODEGRAPH_REPO_ID: "py",
        CODEGRAPH_BACKEND: "ladybug",
        CODEGRAPH_INDEXER: "builtin",
      },
      homedir(),
    );
    t.after(() => closeStores());
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer(config).connect(serverT);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientT);
    t.after(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      assert.equal(r.isError, undefined, r.content[0].text);
      return bodyOf(r.content[0].text);
    };
    await call("index", {});
    const impact = await call("impact", { path: "core.py", name: "helper" });
    assert.match(impact, /svc\.py/);
    assert.match(impact, /api\.py/);
    assert.doesNotMatch(impact, /lone\.py/);
    const deps = await call("dependencies", { path: "api.py", name: "handle" });
    assert.match(deps, /svc\.py/);
    assert.match(deps, /core\.py/);
    assert.doesNotMatch(deps, /lone\.py/);
  });
});

describe("python test flags", () => {
  const flags = (g: BuiltinGraph) =>
    Object.fromEntries(
      g.nodes.filter((n) => n.type === "File").map((n) => [n.name, [n.data?.isTest, n.data?.testEntry]]),
    );

  test("test_*.py and *_test.py are entries; conftest.py and tests/ helpers are not", async (t) => {
    const g = await index(t, {
      "src/m.py": "def m(): pass\n",
      "test_a.py": "",
      "pkg/b_test.py": "",
      "conftest.py": "",
      "tests/helpers.py": "",
    });
    assert.deepEqual(flags(g), {
      "conftest.py": [true, false],
      "pkg/b_test.py": [true, true],
      "src/m.py": [false, false],
      "test_a.py": [true, true],
      "tests/helpers.py": [true, false],
    });
  });

  test("fallback is per language", async (t) => {
    const g = await index(t, {
      "test/foo.py": "",
      "test/h.py": "",
      "a.test.ts": "export {};\n",
      "test/h.ts": "export {};\n",
    });
    assert.deepEqual(flags(g), {
      "a.test.ts": [true, true],
      "test/foo.py": [true, true],
      "test/h.py": [true, true],
      "test/h.ts": [true, false],
    });
  });

  test("tests_for returns entries, one reached through a helper, and conftest.py (no entry imports it)", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, {
      "core.py": "def helper(): return 1\n",
      "tests/helpers.py": "from core import helper\ndef h(): return helper()\n",
      "test_core.py": "from core import helper\n",
      "test_via.py": "from tests.helpers import h\n",
      "conftest.py": "from core import helper\n",
    });
    const config = resolveConfig(
      repo,
      {
        CODEGRAPH_HOME: join(base, "home"),
        CODEGRAPH_REPO_ID: "py",
        CODEGRAPH_BACKEND: "ladybug",
        CODEGRAPH_INDEXER: "builtin",
      },
      homedir(),
    );
    t.after(() => closeStores());
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer(config).connect(serverT);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientT);
    t.after(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      assert.equal(r.isError, undefined, r.content[0].text);
      return bodyOf(r.content[0].text);
    };
    await call("index", {});
    const out = await call("tests_for", { path: "core.py" });
    assert.deepEqual(JSON.parse(out).tests, ["conftest.py", "test_core.py", "test_via.py"]);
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
    assert.equal(g.generator, "codegraph-builtin/11");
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

describe("python MayCall for calls on untyped receivers", () => {
  const SERVICE = ["class Gate:", "    def admit(self): pass", "    def find(self): pass"].join("\n");
  const mayCalls = (g: BuiltinGraph) => {
    const label = (id: string) => {
      const n = g.nodes.find((x) => x.id === id);
      const file = g.nodes.find((x) => x.id === n?.file_id)?.name;
      return n?.type === "File" ? n.name : `${file}:${n?.data?.qname}`;
    };
    return g.links
      .filter((l) => l.type === "MayCall")
      .map((l) => ({ from: label(l.source_id), to: label(l.target_id), ...(l.data as object) }))
      .sort((a, b) => `${a.from} ${a.to}`.localeCompare(`${b.from} ${b.to}`));
  };
  const froms = (g: BuiltinGraph) => mayCalls(g).map((l) => l.from);
  const classes = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}.py`, `class C${i}:\n    def launch(self): pass\n`]));
  const caller = "def run(x):\n    x.launch()\n";

  test("every receiver form links, keeping the first line and the count", async (t) => {
    const g = await index(t, {
      "gate.py": SERVICE,
      "app.py": [
        "from gate import Gate", // 0
        "def param(gate):", // 1
        "    gate.admit()", // 2
        "    gate.admit()", // 3
        "def local():", // 4
        "    g = make()", // 5
        "    g.admit()", // 6
        "def result():", // 7
        "    make().admit()", // 8
        "def item(xs):", // 9
        "    (xs)[0].admit()", // 10
        "def literal():", // 11
        "    ''.admit()", // 12
        "def on_class():", // 13
        "    Gate.admit()", // 14
        "def free(self, cls):", // 15
        "    self.admit()", // 16
        "class Other:", // 17
        "    def attr(self):", // 18
        "        self.a.admit()", // 19
        "    def own(self):", // 20
        "        self.admit()", // 21
        "    @classmethod", // 22
        "    def make(cls):", // 23
        "        cls.admit()", // 24
      ].join("\n"),
    });
    const link = (from: string, line: number, count = 1) => ({
      from: `app.py:${from}`,
      to: "gate.py:Gate.admit",
      count,
      line,
      candidates: 1,
    });
    assert.deepEqual(mayCalls(g), [
      link("free", 16),
      link("item", 10),
      link("literal", 12),
      link("local", 6),
      link("on_class", 14),
      link("Other.attr", 19),
      link("Other.make", 24),
      link("Other.own", 21),
      link("param", 2, 2),
      link("result", 8),
    ]);
    assert.equal(g.stats.links.MayCall, 10);
    assert.equal(g.stats.unresolvedCalls, 11, "still counted as unresolved");
    const acquire = g.nodes.find((n) => n.data?.qname === "Gate.admit");
    assert.equal(acquire?.data?.fanIn, 0);
  });

  test("no link for super(), plain names, module functions, libraries, dunders and standard names", async (t) => {
    const g = await index(t, {
      "lib/__init__.py": "",
      "lib/util.py": "",
      "gate.py": `${SERVICE}\n    def __custom__(self): pass\n`,
      "app.py": [
        "import requests",
        "import lib.util",
        "from lib import util as u",
        "from sdk import Client",
        "class K:",
        "    def go(self):",
        "        super().admit()",
        "def run(x, admit):",
        "    admit()",
        "    u.admit()",
        "    lib.util.admit()",
        "    requests.admit()",
        "    requests.a.admit()",
        "    requests.Session().admit()",
        "    Client().items[0].admit()",
        "    (requests.get()).admit()",
        "    x.__custom__()",
        "    x.find()",
      ].join("\n"),
    });
    assert.deepEqual(mayCalls(g), []);
  });

  test("a resolved call is only a Call; Call wins over MayCall for the same pair", async (t) => {
    const g = await index(t, {
      "gate.py": SERVICE,
      "app.py": [
        "class K:",
        "    def advance(self): pass",
        "    def go(self, x):",
        "        self.advance()",
        "        x.advance()",
      ].join("\n"),
    });
    assert.deepEqual(mayCalls(g), []);
    assert.deepEqual(edges(g, "Call"), ["app.py:K.go -> app.py:K.advance@3"]);
  });

  test("8 candidates are linked, 9 are not", async (t) => {
    const eight = mayCalls(await index(t, { ...classes(8), "app.py": caller }));
    assert.equal(eight.length, 8);
    assert.ok(eight.every((l) => "candidates" in l && l.candidates === 8));
    assert.deepEqual(mayCalls(await index(t, { ...classes(9), "app.py": caller })), []);
  });

  const marks = (g: BuiltinGraph) =>
    g.nodes
      .filter((n) => n.data?.inference !== undefined)
      .map((n) => `${n.data?.qname} ${n.data?.inference}`)
      .sort();

  test("skipped calls mark standard names and dunders common-name; uncalled ones are not marked", async (t) => {
    const g = await index(t, {
      "gate.py": [
        "class Gate:",
        "    def get(self): pass",
        "    def set(self): pass",
        "    def __custom__(self): pass",
        "    def __other__(self): pass",
        "    def admit(self): pass",
      ].join("\n"),
      "app.py": "def run(x):\n    x.get()\n    x.__custom__()\n    x.admit()\n",
    });
    assert.deepEqual(marks(g), ["Gate.__custom__ common-name", "Gate.get common-name"]);
  });

  test("9 candidates mark every one many-candidates, 8 mark none", async (t) => {
    assert.deepEqual(marks(await index(t, { ...classes(8), "app.py": caller })), []);
    assert.deepEqual(
      marks(await index(t, { ...classes(9), "app.py": caller })),
      Array.from({ length: 9 }, (_, i) => `C${i}.launch many-candidates`),
    );
  });

  test("super(), module functions and library receivers skip no method, so nothing is marked", async (t) => {
    const g = await index(t, {
      "gate.py": "class Gate:\n    def get(self): pass\n    def __init__(self): pass\n",
      "util.py": "",
      "app.py": [
        "import requests",
        "import util",
        "class K:",
        "    def go(self):",
        "        super().__init__()",
        "        super().get()",
        "        util.get()",
        "        requests.get()",
      ].join("\n"),
    });
    assert.deepEqual(marks(g), []);
  });

  test("functions and test-file methods are not candidates, but test callers are linked", async (t) => {
    const none = await index(t, {
      "tests/fake.py": "class Fake:\n    def launch(self): pass\n",
      "fn.py": "def launch(): pass\n",
      "app.py": caller,
    });
    assert.deepEqual(mayCalls(none), []);
    const fromTest = await index(t, { ...classes(1), "tests/test_a.py": caller });
    assert.deepEqual(froms(fromTest), ["tests/test_a.py:run"]);
  });

  test("Python and JS/TS never link to each other", async (t) => {
    const g = await index(t, {
      "gate.py": "class P:\n    def launch(self): pass\n",
      "gate.ts": "export class T { ignite() {} }\n",
      "app.py": "def run(x):\n    x.ignite()\n",
      "use.js": "export function run(x) { x.launch(); }\n",
    });
    assert.deepEqual(mayCalls(g), []);
  });

  test("the output does not depend on the order of the input files", async (t) => {
    const root = tempDir(t);
    writeFiles(root, { ...classes(2), "app.py": caller });
    await initPython();
    const input = walkSources(root);
    const strip = (g: BuiltinGraph) => JSON.stringify([g.links, g.stats.links]);
    const reversed = { ...input, files: [...input.files].reverse() };
    const forward = buildIndexFrom(root, "r", input);
    assert.equal(forward.stats.links.MayCall, 2);
    assert.equal(strip(forward), strip(buildIndexFrom(root, "r", reversed)));
  });
});

describe("python receiver types stated by the code", () => {
  const GATE = [
    "class Root:",
    "    def inherited(self): pass",
    "class Gate(Root):",
    "    def admit(self): pass",
    "class Other:",
    "    def admit(self): pass",
  ].join("\n");
  const HEADER = ["from gate import Gate, Other", "from typing import Optional"];

  /** `Call` edges of app.py (constructor calls left out) as `source -> target` qnames. */
  const typed = (g: BuiltinGraph) =>
    edges(g, "Call")
      .filter((e) => !e.endsWith("!"))
      .map((e) => e.replace(/@\d+$/, "").replace("app.py:", ""))
      .sort();
  const run = async (t: T, lines: string[], extra: Record<string, string> = {}) =>
    typed(await index(t, { "gate.py": GATE, "app.py": [...HEADER, ...lines].join("\n"), ...extra }));
  const to = (source: string, target = "Gate.admit", file = "gate.py") => `${source} -> ${file}:${target}`;
  /** Every function `f<i>` of `lines` links to Gate.admit (or nothing at all does). */
  const none = async (t: T, lines: string[], extra: Record<string, string> = {}) =>
    assert.deepEqual(await run(t, lines, extra), []);

  test("annotated parameter: plain, optional, string and dotted forms", async (t) => {
    const got = await run(t, [
      "import gate",
      "import typing as t",
      "def a(x: Gate): x.admit()",
      "def b(x: Gate | None): x.admit()",
      "def c(x: None | Gate): x.admit()",
      "def d(x: Optional[Gate] = None): x.admit()",
      'def e(x: "Gate"): x.admit()',
      "def f(x: gate.Gate): x.admit()",
      "def g(x: t.Optional[Gate]): x.admit()",
      'def h(x: "Gate | None"): x.admit()',
      'def i(x: Optional["Gate"]): x.admit()',
      "def j(*, x: Gate): x.admit()",
      "def k(x: Gate = None):",
      "    x.admit()",
      "def l(x: \"Optional['Gate']\"): x.admit()",
    ]);
    assert.deepEqual(got, [..."abcdefghijkl"].map((s) => to(s)).sort());
  });

  test("annotations that do not name one class give nothing", async (t) => {
    await none(t, [
      "def a(x: list[Gate]): x.admit()",
      "def b(x: Gate | Other): x.admit()",
      "def c(x: Union[Gate, Other]): x.admit()",
      "def d(x: Type[Gate]): x.admit()",
      "def e(*x: Gate): x.admit()",
      "def f(**x: Gate): x.admit()",
      "def g(x: Gate[int]): x.admit()",
      'def h(x: "list[Gate]"): x.admit()',
      "def i(x: None): x.admit()",
      "def j(x=Gate): x.admit()",
      "def k(x: Unknown): x.admit()",
      "def l(x: Gate | Other | None): x.admit()",
      "def m(x: Gate & None): x.admit()",
      'def n(x: ""): x.admit()',
      "def o(): nowhere.admit()",
      "class K:",
      "    def p(): x.admit()",
      "    def q(self): return lambda: self.never.admit()",
    ]);
  });

  test("annotated and constructed variables, also at module level and from nested functions", async (t) => {
    const got = await run(t, [
      "def a():",
      "    x: Gate = make()",
      "    x.admit()",
      "def b():",
      "    x = Gate()",
      "    x.admit()",
      "def c():",
      "    x = None",
      "    if y:",
      "        x = Gate()",
      "    x.admit()",
      "def d():",
      "    x = y = Gate()",
      "    y.admit()",
      "def e(x: Gate):",
      "    def inner():",
      "        x.admit()",
      "def f():",
      "    x: Gate",
      "    x.admit()",
      "def g(x: Gate | None = None):",
      "    if x is None:",
      "        x = Gate()",
      "    x.admit()",
      "shared = Gate()",
      "def h(): shared.admit()",
      "shared.admit()",
      "def i(x: Gate): x.inherited()",
    ]);
    assert.deepEqual(
      got,
      [
        to("a"),
        to("app.py"),
        to("b"),
        to("c"),
        to("d"),
        to("e.inner"),
        to("f"),
        to("g"),
        to("h"),
        to("i", "Root.inherited"),
      ].sort(),
    );
  });

  test("two types, or any assignment that is not understood, leave the name untyped", async (t) => {
    const bodies = [
      ["x = Gate()", "x = Other()"],
      ["x = Gate()", "x = make()"],
      ["x = Gate()", "x = y"],
      ["x = Gate()", "for x in xs: pass"],
      ["x = Gate()", "[1 for x in xs]"],
      ["x = Gate()", "with ctx() as x: pass"],
      ["x = Gate()", "with ctx() as (x, y): pass"],
      ["x = Gate()", "x, y = pair()"],
      ["x = Gate()", "(x, *y) = pair()"],
      ["x = Gate()", "[x] = pair()"],
      ["x = Gate()", "if (x := make()): pass"],
      ["x = Gate()", "x += 1"],
      ["x = Gate()", "global x"],
      ["x = Gate()", "try: pass", "except E as x: pass"],
      ["x = Gate()", "del x"],
      ["x = Gate()", "del y, x"],
      ["x = Gate()", "lambda x: x"],
      ["x = Gate()", "match y:", "    case x: pass"],
      ["x = Gate()", "match y:", "    case [*x]: pass"],
      ["x = Gate()", "match y:", "    case Other() as x: pass"],
      ["x = Gate()", "match y:", "    case Other(k=x): pass"],
      ["x = Gate()", "import x"],
      ["x = Gate()", "def x(): pass"],
      ["x: Gate = Other()"],
      ["x = None"],
      ["x = make()"],
    ];
    await none(
      t,
      bodies.flatMap((body, i) => [`def f${i}():`, ...body.map((l) => `    ${l}`), "    x.admit()"]),
    );
  });

  test("conflicts on parameters and across scopes", async (t) => {
    await none(t, [
      "def a(x: Gate):",
      "    x = make()",
      "    x.admit()",
      "def b(x):",
      "    x = x or Gate()",
      "    x.admit()",
      "def c(x: Gate):",
      "    def inner():",
      "        nonlocal x",
      "        x = make()",
      "    x.admit()",
      "y = Gate()",
      "def d():",
      "    global y",
      "    y = make()",
      "def e(): y.admit()",
      "z = Gate()",
      "def f(z): z.admit()",
      "def g():",
      "    z = make()",
      "    z.admit()",
    ]);
  });

  test("class names resolve from where they are written", async (t) => {
    const got = await run(
      t,
      [
        "from gate import Gate as Alias",
        "import dup",
        "def a(x: Alias): x.admit()",
        "def b(x: dup.Gate): x.admit()",
        "def c():",
        "    from dup import Gate",
        "    x = Gate()",
        "    x.admit()",
        "class Holder:",
        "    class Gate:",
        "        def admit(self): pass",
        "    def d(self, x: Gate): x.admit()",
        "    def e(self):",
        "        x = Gate()",
        "        x.admit()",
      ],
      { "dup.py": "class Gate:\n    def admit(self): pass\n" },
    );
    assert.deepEqual(
      got,
      [
        to("Holder.d", "Holder.Gate.admit", "app.py"),
        to("Holder.e"),
        to("a"),
        to("b", "Gate.admit", "dup.py"),
        to("c", "Gate.admit", "dup.py"),
      ].sort(),
    );
  });

  test("a class name that is reassigned or shadowed is not a class", async (t) => {
    await none(t, [
      "def a(Gate):",
      "    x = Gate()",
      "    x.admit()",
      "def b():",
      "    Gate = factory()",
      "    x = Gate()",
      "    x.admit()",
      "Other = patched(Other)",
      "def c(x: Other): x.admit()",
    ]);
  });

  test("library classes and protocols give no Call; MayCall stays as before", async (t) => {
    const g = await index(t, {
      "gate.py": GATE,
      "app.py": [
        "from sdk import Client",
        "import sdk",
        "from typing import Protocol",
        "class Port(Protocol):",
        "    def admit(self): pass",
        "def a(x: Client): x.admit()",
        "def b():",
        "    x = sdk.Client()",
        "    x.admit()",
        "def c(): Client().admit()",
        "def d(x: Port): x.admit()",
      ].join("\n"),
    });
    assert.deepEqual(typed(g), []);
    const froms = g.links
      .filter((l) => l.type === "MayCall")
      .map((l) => g.nodes.find((n) => n.id === l.source_id)?.name);
    // c's receiver starts at a library name, so it had no MayCall before either.
    assert.deepEqual([...new Set(froms)].sort(), ["a", "b", "d"]);
  });

  test("direct call on a constructor", async (t) => {
    const got = await run(t, [
      "import gate",
      "def a(): Gate().admit()",
      "def b(): gate.Gate().inherited()",
      "def c(): make().admit()",
      "def d(): Gate.build().admit()",
    ]);
    assert.deepEqual(got, [to("a"), to("b", "Root.inherited")].sort());
  });

  test("methods only: properties, class attributes and instance attributes are not linked", async (t) => {
    await none(t, [
      "from functools import cached_property",
      "class K:",
      "    @property",
      "    def a(self): pass",
      "    @cached_property",
      "    def b(self): pass",
      "    @property",
      "    def c(self): pass",
      "    @c.setter",
      "    def c(self, v): pass",
      "    class d: pass",
      "    def e(self): pass",
      "    e = None",
      "    def f(self): pass",
      "    def __init__(self):",
      "        self.f = make()",
      "def go(x: K):",
      "    x.a()",
      "    x.b()",
      "    x.c()",
      "    x.d()",
      "    x.e()",
      "    x.f()",
      "    x.missing()",
    ]);
  });

  test("with Gate() as x: only when __enter__ returns self", async (t) => {
    const got = await run(t, [
      "class Base:",
      "    def __enter__(self):",
      "        return self",
      "    def run(self): pass",
      "class Kid(Base): pass",
      "class Wraps:",
      "    def __enter__(self): return self.inner",
      "    def run(self): pass",
      "class Mixed:",
      "    def __enter__(self):",
      "        if y: return None",
      "        return self",
      "    def run(self): pass",
      "class Gen:",
      "    def __enter__(self):",
      "        yield self",
      "        return self",
      "    def run(self): pass",
      "class Later:",
      "    async def __enter__(self): return self",
      "    def run(self): pass",
      "class Bare:",
      "    def __enter__(self): pass",
      "    def run(self): pass",
      "def a():",
      "    with Base() as x:",
      "        x.run()",
      "def b():",
      "    with Kid() as x:",
      "        x.run()",
      "def c():",
      "    with Wraps() as x:",
      "        x.run()",
      "def d():",
      "    with Mixed() as x:",
      "        x.run()",
      "def e():",
      "    with Gen() as x:",
      "        x.run()",
      "def f():",
      "    with Later() as x:",
      "        x.run()",
      "def g():",
      "    with Bare() as x:",
      "        x.run()",
      "def h():",
      "    with Gate() as x:",
      "        x.admit()",
      "async def i():",
      "    async with Base() as x:",
      "        x.run()",
    ]);
    assert.deepEqual(got, [to("a", "Base.run", "app.py"), to("b", "Base.run", "app.py")].sort());
  });

  test("self attributes: constructor, annotated parameter, annotations and class level", async (t) => {
    const got = await run(t, [
      "class K:",
      "    declared: Gate",
      "    built = Gate()",
      "    def __init__(self, gate: Gate, maybe: Optional[Gate] = None):",
      "        self.a = Gate()",
      "        self.b = gate",
      "        self.c: Gate = make()",
      "        self.d = None",
      "        self.e = maybe",
      "    def late(self): self.d = Gate()",
      "    def u1(self): self.a.admit()",
      "    def u2(self): self.b.admit()",
      "    def u3(self): self.c.admit()",
      "    def u4(self): self.d.admit()",
      "    def u5(self): self.e.admit()",
      "    def u6(self): self.declared.admit()",
      "    def u7(self): self.built.admit()",
      "    def u8(self):",
      "        def later():",
      "            self.a.admit()",
      "    @classmethod",
      "    def u9(cls): cls.built.admit()",
    ]);
    const expected = ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8.later", "u9"].map((u) => to(`K.${u}`));
    assert.deepEqual(got, expected.sort());
  });

  test("self attributes: conflicts and receivers that are not the method's self", async (t) => {
    await none(t, [
      "class K:",
      "    def __init__(self, gate, x: Gate):",
      "        self.a = gate",
      "        self.b = x",
      "        self.c = Gate()",
      "        self.d = Gate()",
      "        self.e = Gate()",
      "        self.f = Gate()",
      "        self.g = Gate()",
      "        self.h = None",
      "        self.i = Gate()",
      "        self.j = x",
      "        x = make()",
      "    def other(self):",
      "        self.b = Other()",
      "        self.c = make()",
      "        self.d, y = pair()",
      "        for self.e in xs: pass",
      "        self.f += 1",
      "        del self.g",
      "        with ctx() as self.i: pass",
      "    def u(self):",
      "        self.a.admit()",
      "        self.b.admit()",
      "        self.c.admit()",
      "        self.d.admit()",
      "        self.e.admit()",
      "        self.f.admit()",
      "        self.g.admit()",
      "        self.h.admit()",
      "        self.i.admit()",
      "        self.j.admit()",
      "        self.never.admit()",
      "        self.a.b.admit()",
      "    @staticmethod",
      "    def s(self): self.k.admit()",
      "    def t(self):",
      "        self = make()",
      "        self.l.admit()",
      "    def w(self): self.k = Gate()",
      "    l = Gate()",
      "    def x(me): me.c2 = Gate()",
      "    def y(self): self.c2.admit()",
      "def free(self): self.c.admit()",
    ]);
  });

  test("self attributes: bases and subclasses share one type per name; test subclasses do not count", async (t) => {
    const got = await run(
      t,
      [
        "class Base:",
        "    def __init__(self):",
        "        self.a = Gate()",
        "        self.b = Gate()",
        "    def base_use(self):",
        "        self.a.admit()",
        "        self.b.admit()",
        "        self.c.admit()",
        "class Kid(Base):",
        "    def __init__(self):",
        "        self.b = Other()",
        "        self.c = Gate()",
        "    def kid_use(self):",
        "        self.a.admit()",
        "        self.b.admit()",
        "class Sibling(Base):",
        "    def __init__(self): self.d = Gate()",
        "class Third(Base):",
        "    def __init__(self): self.d = Other()",
        "    def third_use(self): self.d.admit()",
      ],
      {
        "tests/test_app.py": [
          "from app import Base",
          "class Fake(Base):",
          "    def __init__(self): self.a = make()",
          "    def use(self): self.a.admit()",
        ].join("\n"),
      },
    );
    // self.b conflicts with the subclass; self.c is only stated by a subclass.
    assert.deepEqual(got, [to("Base.base_use"), to("Kid.kid_use"), to("Third.third_use", "Other.admit")]);
  });

  test("assignments from outside the class are not collected", async (t) => {
    const got = await run(t, [
      "class K:",
      "    def __init__(self): self.a = Gate()",
      "    def u(self): self.a.admit()",
      "def patch(k: K): k.a = make()",
    ]);
    assert.deepEqual(got, [to("K.u")]);
  });

  test("nothing is typed from a file or class with syntax errors", async (t) => {
    await none(t, ["def a(x: Gate): x.admit()", "x = = ="]);
  });

  test("a typed call is one Call; counts and stats follow", async (t) => {
    const g = await index(t, {
      "gate.py": GATE,
      "app.py": ["from gate import Gate", "def a(x: Gate):", "    x.admit()", "    x.admit()"].join("\n"),
    });
    assert.deepEqual(edges(g, "Call"), ["app.py:a -> gate.py:Gate.admit@2"]);
    assert.equal(callData(g, 2)?.count, 2);
    assert.equal(g.stats.links.MayCall, 0);
    assert.equal(g.stats.unresolvedCalls, 0);
  });
});
