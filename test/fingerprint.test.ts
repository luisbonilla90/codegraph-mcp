// Entity fingerprints (sigHash/bodyHash), seen through diffGraphs: what keeps them, what changes
// exactly the signature or exactly the body, nested entities, overloads, and pairing of homonyms.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, before, describe, test } from "node:test";
import { walkSources } from "../src/access/repository/walk.ts";
import type { BuiltinGraph } from "../src/contracts/graph.ts";
import { diffGraphs } from "../src/engines/diff.ts";
import { buildIndex, prepareIndex } from "../src/engines/indexing/ts-indexer.ts";
import { tempDir, writeFiles } from "./helpers.ts";

function index(t: Pick<TestContext, "after">, file: string, source: string): BuiltinGraph {
  const root = tempDir(t);
  writeFiles(root, { [file]: source });
  return buildIndex(root, "r");
}

/** "change qname" of every modified, added and removed entity between two versions of one file. */
function changes(t: Pick<TestContext, "after">, file: string, before: string, after: string): string[] {
  const d = diffGraphs(index(t, file, before), index(t, file, after), { maxItems: 100 });
  return [
    ...d.entities.modified.items.map((e) => `${e.change} ${e.qname}`),
    ...d.entities.added.items.map((e) => `added ${e.qname}`),
    ...d.entities.removed.items.map((e) => `removed ${e.qname}`),
  ];
}

before(async () => {
  await prepareIndex({ files: [{ abs: "/a.py", rel: "a.py", size: 0, mtimeMs: 0 }], skipped: [] });
});

type Case = [name: string, before: string, after: string, expected?: string[], file?: string];

function table(title: string, file: string, cases: Case[]) {
  describe(title, () => {
    for (const [name, one, two, expected = [], other] of cases) {
      test(name, (t) => {
        assert.notEqual(one, two, "the case must change the text");
        assert.deepEqual(changes(t, other ?? file, one, two), expected);
      });
    }
  });
}

const SIG = ["signature f"];
const BODY = ["body f"];

table("TS/JS edits that keep the hashes", "a.ts", [
  [
    "whitespace and line moves",
    "function f(a: number) { return a + 1; }",
    "\n\nfunction f( a : number )\n{\n  return a+1;\n}",
  ],
  [
    "comments and JSDoc",
    "function f(a: number) { return a; }",
    "/** Doc. */\nfunction f(a: number /* n */) {\n  // why\n  return a; // x\n}",
  ],
  ["semicolons", "function f() { let a = 1\n return a }", "function f() { let a = 1; return a; };"],
  ["stray semicolons", "function f() { g() }", "function f() { ; g();; }"],
  [
    "trailing commas",
    "function f(a, b) { return [{ a, b }, g(a, b)]; }",
    "function f(a, b,) { return [{ a, b, }, g(a, b,),]; }",
  ],
  [
    "type literal separators",
    "function f(a: { x: number; y: number }) {}",
    "function f(a: { x: number, y: number, }) {}",
  ],
  ["string quotes", "function f(a = 'x') { return 'it\\'s'; }", 'function f(a = "x") { return "it\'s"; }'],
  ["parentheses around an arrow parameter", "const f = x => g(y => y);", "const f = (x) => g((y) => y);"],
  ["redundant parentheses", "function f(a) { return a && a; }", "function f(a) {\n  return (\n    a && a\n  );\n}"],
  ["redundant type parentheses", "function f(a: string) {}", "function f(a: (string)) {}"],
  [
    "leading union and intersection bars",
    "function f(a: A | B, b: C & D) {}",
    "function f(a:\n | A\n | B, b:\n & C\n & D) {}",
  ],
  ["a single-member union", "function f(a: A) {}", "function f(a:\n | A) {}"],
  [
    "JSX re-wrapping",
    "const f = () => <p a='1'>hello world</p>;",
    'const f = () => (\n  <p a="1">\n    hello\n    world\n  </p>\n);',
    [],
    "a.tsx",
  ],
  [
    "a JSX space written as an expression",
    "const f = () => <p>hello <b /> world</p>;",
    'const f = () => (\n  <p>\n    hello{" "}\n    <b />{" "}\n    world\n  </p>\n);',
    [],
    "a.tsx",
  ],
  [
    "comment-only JSX braces",
    "function f() { return <p><br /></p>; }",
    "function f() {\n  return (\n    <p>\n      {/* note */}\n      <br />\n    </p>\n  );\n}",
    [],
    "a.tsx",
  ],
  ["CRLF inside a template", "function f() { return `a\nb${1}c\nd`; }", "function f() { return `a\r\nb${1}c\r\nd`; }"],
  ["class element semicolons", "class f { a = 1\n m() {} }", "class f { a = 1; ; m() {}; }"],
]);

table(
  "TS/JS edits that change the body",
  "a.ts",
  [
    ["renaming a local", "function f() { const a = 1; return a; }", "function f() { const b = 1; return b; }", BODY],
    ["a binary operator", "function f(a, b) { return a + b; }", "function f(a, b) { return a - b; }", BODY],
    ["prefix for postfix", "function f(a) { a++; }", "function f(a) { ++a; }", BODY],
    ["a prefix operator", "function f(a) { return !a; }", "function f(a) { return -a; }", BODY],
    ["the comma operator", "function f(a, b) { return (a, b); }", "function f(a, b) { return a + b; }", BODY],
    ["a number literal", "function f() { return 16; }", "function f() { return 0x10; }", BODY],
    ["a bigint literal", "function f() { return 1n; }", "function f() { return 2n; }", BODY],
    ["a string literal", "function f() { return 'a'; }", "function f() { return 'b'; }", BODY],
    ["template text", "function f(a) { return `x${a}y${a}z`; }", "function f(a) { return `x${a}y ${a}z`; }", BODY],
    ["a plain template", "function f() { return `a b`; }", "function f() { return `a  b`; }", BODY],
    ["regex text", "function f(a) { return /a+/.test(a); }", "function f(a) { return /a*/.test(a); }", BODY],
    ["const vs let", "function f() { const a = 1; return a; }", "function f() { let a = 1; return a; }", BODY],
    ["call shape", "function f(a, b) { g(a, (b)); }", "function f(a, b) { g(a(b)); }", BODY],
    ["for header position", "function f(a) { for (a;;) {} }", "function f(a) { for (;a;) {} }", BODY],
    ["an array hole", "function f(a) { return [a]; }", "function f(a) { return [, a]; }", BODY],
    [
      "parentheses that end an optional chain",
      "function f(a) { return a?.b.c; }",
      "function f(a) { return (a?.b).c; }",
      BODY,
    ],
    ["splitting a word", "function f(ab) { return ab; }", "function f(ab) { return a.b; }", BODY],
    ["keyof", "function f(a) { let b: A; }", "function f(a) { let b: keyof A; }", BODY],
    ["JSX text", "const f = () => <p>a b</p>;", "const f = () => <p>a c</p>;", BODY],
    ["a meaningful JSX space", "const f = () => <p><b /> and</p>;", "const f = () => <p><b />and</p>;", BODY],
    ["an expression body", "const f = (a: number) => a;", "const f = (a: number) => a * 2;", BODY],
  ].map(
    ([name, one, two, expected]) => [name, one, two, expected, String(one).includes("<p>") ? "a.tsx" : "a.ts"] as Case,
  ),
);

table("TS/JS edits that change the signature", "a.ts", [
  ["a parameter type", "function f(a: string) {}", "function f(a: number) {}", SIG],
  ["a default value", "function f(a = 1) {}", "function f(a = 2) {}", SIG],
  ["an optional mark", "function f(a: string) {}", "function f(a?: string) {}", SIG],
  ["a return type", "function f(): A { return g(); }", "function f(): B { return g(); }", SIG],
  ["async", "const f = () => g();", "const f = async () => g();", SIG],
  ["a generator star", "function f() {}", "function* f() {}", SIG],
  ["type parameters", "function f<T>(a: T) {}", "function f<T extends object>(a: T) {}", SIG],
  ["export, without a body change", "function f() {}", "export function f() {}", SIG],
  ["a later export list", "function f() {}", "function f() {}\nexport { f };", SIG],
  ["signature and body", "function f(a) { return 1; }", "function f(a, b) { return 2; }", SIG],
  ["the wrapper", "const f = memo(() => 1);", "const f = forwardRef(() => 1);", SIG],
  ["a decorator", "class C { @a() f() {} }", "class C { @b() f() {} }", ["signature C.f"]],
  [
    "CommonJS export form",
    "exports.f = function (a) { return a; };",
    "module.exports.f = function (a) { return a; };",
    SIG,
    "a.js",
  ],
  ["CommonJS body", "exports.f = () => 1;", "exports.f = () => 2;", BODY, "a.js"],
]);

table("classes", "a.ts", [
  ["a field initialiser is body", "class f { a = 1; }", "class f { a = 2; }", BODY],
  ["adding an initialiser is body", "class f { a: number; }", "class f { a: number = 1; }", BODY],
  ["moving an initialiser to another field is body", "class f { a = 1; b; }", "class f { a; b = 1; }", BODY],
  ["a static block is body", "class f { static { g(1); } }", "class f { static { g(2); } }", BODY],
  ["a field type is signature", "class f { a: string = x; }", "class f { a: number = x; }", SIG],
  ["a new field is signature", "class f { a; }", "class f { a; b; }", SIG],
  ["heritage is signature", "class f extends A {}", "class f extends B {}", SIG],
  ["an index signature is signature", "class f { [k: string]: A }", "class f { [k: string]: B }", SIG],
  ["a class decorator is signature", "@a() class f {}", "@b() class f {}", SIG],
  ["a class expression", "const f = class { a = 1; };", "const f = class { a = 2; };", BODY],
]);

const property = (value: string) => `class C { f = ${value}; }`;

table("arrow properties are entities: only the function body is body", "a.ts", [
  [
    "a parameter",
    property("(a: number) => { return a; }"),
    property("(a: string) => { return a; }"),
    ["signature C.f"],
  ],
  ["a return type", property("(): A => g()"), property("(): B => g()"), ["signature C.f"]],
  ["the body", property("(a) => { return a; }"), property("(a) => { return -a; }"), ["body C.f"]],
  ["an expression body", property("(a) => a"), property("(a) => -a"), ["body C.f"]],
  ["the wrapper", property("memo(() => 1)"), property("forwardRef(() => 1)"), ["signature C.f"]],
]);

table("nested entities do not modify their container", "a.ts", [
  ["editing a method", "class C { m() { return 1; } }", "class C { m() { return 2; } }", ["body C.m"]],
  ["adding a method", "class C { a; }", "class C { a; m() {} }", ["added C.m"]],
  ["removing an arrow property", "class C { a; h = () => 1; }", "class C { a; }", ["removed C.h"]],
  [
    "an abstract method",
    "abstract class C { abstract m(): A; }",
    "abstract class C { abstract m(): B; }",
    ["signature C.m"],
  ],
  ["a constructor", "class C { constructor(a) {} }", "class C { constructor(a, b) {} }", ["signature C.constructor"]],
  ["an accessor", "class C { get x() { return 1; } }", "class C { get x() { return 2; } }", ["body C.get x"]],
  [
    "an inner arrow function",
    "function f() { const g = () => 1; return g(); }",
    "function f() { const g = (a) => 2; return g(); }",
    ["signature f.g"],
  ],
  ["adding an inner function", "function f() { g(); }", "function f() { function h() {} g(); }", ["added f.h"]],
  [
    "a method of an object literal",
    "function f() { return { m() { return 1; } }; }",
    "function f() { return { m() { return 2; } }; }",
    ["body f.m"],
  ],
  [
    "an inner declaration of several",
    "function f() { const a = () => 1, b = 2; }",
    "function f() { const a = () => 3, b = 2; }",
    ["body f.a"],
  ],
]);

table("interfaces, types, enums and namespaces", "a.ts", [
  ["an interface member", "interface f { a: string }", "interface f { a: number }", SIG],
  ["interface heritage", "interface f extends A {}", "interface f extends B {}", SIG],
  ["a type alias", "type f = A | B;", "type f = A & B;", SIG],
  ["an enum value", "enum f { A = 1 }", "enum f { A = 2 }", SIG],
  ["a namespace statement is body", "namespace f { g(1); }", "namespace f { g(2); }", BODY],
  ["a namespace header is signature", "namespace f { g(); }", "export namespace f { g(); }", SIG],
  [
    "a namespace member entity",
    "namespace f { function g() {} }",
    "namespace f { function g() { h(); } }",
    ["body f.g"],
  ],
  ["a nested namespace", "namespace f.g { h(1); }", "namespace f.g { h(2); }", ["body f.g"]],
]);

const overloads = (first: string) => `function f(a: ${first}): void;\nfunction f(a: number): void;\nfunction f(a) {}`;
const methods = (first: string) => `class C {\n  m(a: ${first}): void;\n  m(a: number): void;\n  m(a) {}\n}`;

table("overload signatures belong to the implementation", "a.ts", [
  ["of a function", overloads("string"), overloads("boolean"), SIG],
  ["of a method, not of the class", methods("string"), methods("boolean"), ["signature C.m"]],
  [
    "of a constructor",
    "class C {\n  constructor(a: string);\n  constructor(a) {}\n}",
    "class C {\n  constructor(a: boolean);\n  constructor(a) {}\n}",
    ["signature C.constructor"],
  ],
  [
    "inside a namespace",
    `namespace n {\n${overloads("string")}\n}`,
    `namespace n {\n${overloads("boolean")}\n}`,
    ["signature n.f"],
  ],
  [
    "of a default export",
    "export default function (a: string): void;\nexport default function (a) {}",
    "export default function (a: boolean): void;\nexport default function (a) {}",
    ["signature default"],
  ],
  [
    "a preceding declaration of another name is not one",
    "declare function g(a: string): void;\nfunction f() {}",
    "declare function g(a: number): void;\nfunction f() {}",
  ],
  [
    "a preceding abstract method is not one",
    "abstract class C {\n  abstract m(a: A): void;\n  n() {}\n}",
    "abstract class C {\n  abstract m(a: B): void;\n  n() {}\n}",
    ["signature C.m"],
  ],
]);

table("Python", "a.py", [
  [
    "layout, comments, quotes, commas and continuations",
    "def f(a, b='x'):\n    return g(a, b, {'k': f'{a}!'})\n",
    '\n\n# c\ndef f(a, b="x",):  # c\n    # c\n    return g(\n        a, \\\n        b,\n        {"k": f"{a}!",},\n    );\n',
  ],
  ["redundant parentheses", "def f(a):\n    return a and a\n", "def f(a):\n    return (\n        a and a\n    )\n"],
  [
    "parentheses a formatter adds when it wraps",
    "def f(a, b):\n    from m import x, y\n    a, b = b, a\n    for c, d in a:\n        pass\n    with g() as h, g() as i:\n        return a, b\n",
    "def f(a, b):\n    from m import (\n        x,\n        y,\n    )\n    (a, b) = (\n        b,\n        a,\n    )\n    for (c, d) in a:\n        pass\n    with (\n        g() as h,\n        g() as i,\n    ):\n        return (a, b)\n",
  ],
  [
    "docstring re-indentation and trailing blanks, parentheses around one target",
    'def f():\n    """ Doc.   \n\n    Args:\n    """\n    x = 1\n',
    'def f():\n    """Doc.\n\n        Args:"""\n    (x) = 1\n',
  ],
  ["a one-element target", "def f(a):\n    x = a\n", "def f(a):\n    (x,) = a\n", BODY],
  ["blanks in a string that is a value", 'def f():\n    return """a """\n', 'def f():\n    return """a"""\n', BODY],
  ["the escapes a change of quotes needs", "def f():\n    return 'a \"b\"'\n", 'def f():\n    return "a \\"b\\""\n'],
  ["an escaped backslash", "def f():\n    return 'a\\\\n'\n", "def f():\n    return 'a\\n'\n", BODY],
  ["an argument that becomes a tuple", "def f(a, b):\n    g(a, b)\n", "def f(a, b):\n    g((a, b))\n", BODY],
  ["renaming a local", "def f():\n    a = 1\n    return a\n", "def f():\n    b = 1\n    return b\n", BODY],
  ["an operator", "def f(a):\n    return a + 1\n", "def f(a):\n    return a - 1\n", BODY],
  ["a docstring", 'def f():\n    """a"""\n', 'def f():\n    """b"""\n', BODY],
  ["string content", "def f():\n    return 'a\\n b'\n", "def f():\n    return 'a\\n  b'\n", BODY],
  ["a format specifier", "def f(a):\n    return f'{a:>10}'\n", "def f(a):\n    return f'{a:>11}'\n", BODY],
  ["a one-element tuple", "def f(a):\n    return (a)\n", "def f(a):\n    return (a,)\n", BODY],
  ["call shape", "def f(a, b):\n    g(a, (b))\n", "def f(a, b):\n    g(a(b))\n", BODY],
  ["a parameter", "def f(a):\n    pass\n", "def f(a, b):\n    pass\n", SIG],
  ["a default", "def f(a=1):\n    pass\n", "def f(a=2):\n    pass\n", SIG],
  ["a return type", "def f() -> int:\n    pass\n", "def f() -> str:\n    pass\n", SIG],
  ["async", "def f():\n    pass\n", "async def f():\n    pass\n", SIG],
  ["a decorator", "@a\ndef f():\n    pass\n", "@b\ndef f():\n    pass\n", SIG],
  ["class bases", "class f(A):\n    pass\n", "class f(B):\n    pass\n", SIG],
  ["a class attribute is body", "class f:\n    a = 1\n", "class f:\n    a = 2\n", BODY],
  [
    "a method does not modify its class",
    "class C:\n    a = 1\n    def m(self):\n        return 1\n",
    "class C:\n    a = 1\n    @dec\n    def m(self):\n        return 2\n",
    ["signature C.m"],
  ],
  [
    "a nested def under a condition does not modify its container",
    "def f(x):\n    if x:\n        class g:\n            a = 1\n",
    "def f(x):\n    if x:\n        class g:\n            a = 2\n",
    ["body f.g"],
  ],
]);

// Homonyms: several `helper` functions in one file, told apart only by their hashes.
const helper = (value: number, params = "") => `{\n  function helper(${params}) { return ${value}; }\n}\n`;
const helpers = (...values: number[]) => values.map((v) => helper(v)).join("");

table("pairing of homonyms", "a.ts", [
  ["insert on top", helpers(1, 2, 3), helpers(0, 1, 2, 3), ["added helper"]],
  ["remove the first", helpers(1, 2, 3), helpers(2, 3), ["removed helper"]],
  ["reorder", helpers(1, 2, 3), helpers(3, 1, 2)],
  ["edit one of several", helpers(1, 2, 3), helpers(1, 9, 3), ["body helper"]],
  ["insert on top and edit one", helpers(1, 2), helpers(0, 9) + helpers(2), ["body helper", "added helper"]],
  [
    "the same body pairs before the same signature",
    helper(1) + helper(2, "a"),
    helper(2) + helper(3),
    ["signature helper", "body helper"],
  ],
]);

describe("diffGraphs on hashes", () => {
  test("modified is ordered signature first, then by key, capped and counted per file", (t) => {
    const source = (n: number, params: string) =>
      `function a() { return ${n}; }\nfunction b(${params}) {}\nfunction c() { return ${n}; }\n`;
    const [base, head] = [index(t, "a.ts", source(1, "")), index(t, "a.ts", source(2, "x"))];
    const d = diffGraphs(base, head);
    assert.deepEqual(d.entities.modified.items, [
      { file: "a.ts", kind: "Function", qname: "b", line: 1, change: "signature" },
      { file: "a.ts", kind: "Function", qname: "a", line: 0, change: "body" },
      { file: "a.ts", kind: "Function", qname: "c", line: 2, change: "body" },
    ]);
    assert.deepEqual(d.entities.inModifiedFiles.items, [{ file: "a.ts", entities: 3 }]);
    const capped = diffGraphs(base, head, { maxItems: 2 });
    assert.equal(capped.entities.modified.total, 3);
    assert.equal(capped.entities.modified.truncated, true);
    assert.equal(capped.truncated, true);
  });

  test("a side without hashes reports nothing as modified", (t) => {
    const head = index(t, "a.ts", "function f() { return 2; }");
    const base = structuredClone(index(t, "a.ts", "function f() { return 1; }"));
    for (const n of base.nodes) if (n.data) n.data.sigHash = undefined;
    assert.equal(diffGraphs(base, head).entities.modified.total, 0);
    assert.equal(diffGraphs(head, base).entities.modified.total, 0);
  });

  test("hashes are 16 hex characters; only entities with a body have bodyHash", (t) => {
    const root = tempDir(t);
    writeFiles(join(root), {
      "a.ts": "interface I { m(): void }\nabstract class C { abstract m(): void; }\nfunction f() {}\n",
    });
    const data = new Map(buildIndex(root, "r").nodes.map((n) => [n.name, n.data ?? {}]));
    for (const name of ["I", "C", "m", "f"]) assert.match(String(data.get(name)?.sigHash), /^[0-9a-f]{16}$/);
    for (const name of ["C", "f"]) assert.match(String(data.get(name)?.bodyHash), /^[0-9a-f]{16}$/);
    for (const name of ["I", "m"]) assert.ok(!("bodyHash" in (data.get(name) ?? {})), name);
  });
});
