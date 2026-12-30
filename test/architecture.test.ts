import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import { join, posix, sep } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import ts from "typescript";
import { walkSources } from "../src/access/repository/walk.ts";
import { createServer } from "../src/clients/server.ts";
import { resolveConfig } from "../src/utilities/config.ts";
import { ROOT, readJson, tempDir } from "./helpers.ts";

type Layer = "clients" | "manager" | "engines" | "access" | "utilities" | "contracts";
type Unit = { layer: Layer; component: string };

// IDesign (Löwy) layers: layer -> component -> src-relative files.
const LAYERS: Record<Layer, Record<string, string[]>> = {
  clients: {
    clients: [
      "clients/index.ts",
      "clients/cli.ts",
      "clients/cli-args.ts",
      "clients/server.ts",
      "clients/index-summary.ts",
    ],
  },
  manager: {
    manager: [
      "managers/codegraph-manager.ts",
      "managers/sync.ts",
      "managers/diff-tool.ts",
      "managers/indexer.ts",
      "managers/base-index.ts",
      "managers/roots.ts",
    ],
  },
  engines: {
    indexing: [
      "engines/indexing/ts-indexer.ts",
      "engines/indexing/ts-indexer/commit-fs.ts",
      "engines/indexing/ts-indexer/context.ts",
      "engines/indexing/ts-indexer/discover.ts",
      "engines/indexing/ts-indexer/edges.ts",
      "engines/indexing/ts-indexer/entities.ts",
      "engines/indexing/ts-indexer/fingerprint.ts",
      "engines/indexing/ts-indexer/metrics.ts",
      "engines/indexing/ts-indexer/program.ts",
      "engines/indexing/ts-indexer/standard-names.ts",
      "engines/indexing/py-indexer.ts",
      "engines/indexing/py-indexer/calls.ts",
      "engines/indexing/py-indexer/fingerprint.ts",
      "engines/indexing/py-indexer/grammar.ts",
      "engines/indexing/py-indexer/standard-names.ts",
      "engines/indexing/py-indexer/types.ts",
      "engines/indexing/index-common.ts",
    ],
    analysis: ["engines/analysis/graph.ts", "engines/analysis/queries.ts"],
    diff: ["engines/diff.ts"],
  },
  access: {
    "graph-store": [
      "access/graph-store/ladybug.ts",
      "access/graph-store/csv.ts",
      "access/graph-store/stores.ts",
      "access/graph-store/projection.ts",
      "access/graph-store/query-guard.ts",
    ],
    index: ["access/index-access.ts"],
    repository: [
      "access/repository/git.ts",
      "access/repository/walk.ts",
      "access/repository/base.ts",
      "access/repository/repository-access.ts",
      "access/repository/worktrees.ts",
    ],
  },
  utilities: {
    utilities: ["utilities/compare.ts", "utilities/fsutil.ts", "utilities/logger.ts", "utilities/config.ts"],
  },
  contracts: {
    contracts: ["contracts/errors.ts", "contracts/graph.ts", "contracts/repository.ts", "contracts/store.ts"],
  },
};

// Other layers a layer may import. The same layer and component is always allowed.
const MAY_IMPORT: Record<Layer, Layer[]> = {
  clients: ["manager", "utilities", "contracts"],
  manager: ["engines", "access", "utilities", "contracts"],
  engines: ["access", "utilities", "contracts"],
  access: ["utilities", "contracts"],
  utilities: ["utilities", "contracts"],
  contracts: ["contracts"],
};

// Known violations. This list may only shrink: never add an entry to make a change pass.
const BASELINE: string[] = [];

// The src files that import each external package.
const PACKAGES: Record<string, string[]> = {
  "@ladybugdb/core": ["access/graph-store/ladybug.ts"],
  "@modelcontextprotocol/sdk": ["clients/cli.ts", "clients/index.ts", "clients/server.ts"],
  typescript: [
    "engines/indexing/ts-indexer/commit-fs.ts",
    "engines/indexing/ts-indexer/context.ts",
    "engines/indexing/ts-indexer/discover.ts",
    "engines/indexing/ts-indexer/edges.ts",
    "engines/indexing/ts-indexer/entities.ts",
    "engines/indexing/ts-indexer/fingerprint.ts",
    "engines/indexing/ts-indexer/metrics.ts",
    "engines/indexing/ts-indexer/program.ts",
  ],
  "web-tree-sitter": [
    "engines/indexing/py-indexer.ts",
    "engines/indexing/py-indexer/calls.ts",
    "engines/indexing/py-indexer/fingerprint.ts",
    "engines/indexing/py-indexer/grammar.ts",
    "engines/indexing/py-indexer/types.ts",
  ],
  zod: ["clients/server.ts"],
};

function isAllowed(from: Unit, to: Unit): boolean {
  return (from.layer === to.layer && from.component === to.component) || MAY_IMPORT[from.layer].includes(to.layer);
}

/** Every module specifier in a source file; null for one that is not a string literal. */
function specifiers(source: string): (string | null)[] {
  const found: (string | null)[] = [];
  const add = (node: ts.Node | undefined) => found.push(node && ts.isStringLiteralLike(node) ? node.text : null);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      if (isRequire || callee.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest));
  return found;
}

function packageName(specifier: string): string {
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

const SRC = join(ROOT, "src");
const files = readdirSync(SRC, { recursive: true, encoding: "utf-8" })
  .map((f) => f.split(sep).join("/"))
  .filter((f) => f.endsWith(".ts"))
  .sort();

const mapped: string[] = [];
const units = new Map<string, Unit>();
for (const [layer, components] of Object.entries(LAYERS) as [Layer, Record<string, string[]>][]) {
  for (const [component, members] of Object.entries(components)) {
    for (const file of members) {
      mapped.push(file);
      units.set(file, { layer, component });
    }
  }
}

const violations = new Set<string>();
const packages: Record<string, Set<string>> = {};
const nonLiteral: string[] = [];
const unresolved: string[] = [];
const bareBuiltins: string[] = [];
for (const file of files) {
  for (const specifier of specifiers(readFileSync(join(SRC, file), "utf-8"))) {
    if (specifier === null) {
      nonLiteral.push(file);
    } else if (/^\.\.?(\/|$)/.test(specifier)) {
      const target = posix.join(posix.dirname(file), specifier);
      const from = units.get(file);
      const to = units.get(target);
      if (!files.includes(target)) unresolved.push(`${file}: ${specifier}`);
      else if (from && to && !isAllowed(from, to)) violations.add(`${file} -> ${target}`);
    } else if (isBuiltin(specifier)) {
      if (!specifier.startsWith("node:")) bareBuiltins.push(`${file}: ${specifier}`);
    } else {
      const name = packageName(specifier);
      packages[name] ??= new Set();
      packages[name].add(file);
    }
  }
}

describe("dependency extraction", () => {
  const forms: [string, string, (string | null)[]][] = [
    ["default import", 'import a from "./a.ts";', ["./a.ts"]],
    ["type-only import", 'import type { A } from "./a.ts";', ["./a.ts"]],
    ["side-effect import", 'import "./a.ts";', ["./a.ts"]],
    ["named re-export", 'export { a } from "./a.ts";', ["./a.ts"]],
    ["star type re-export", 'export type * from "./a.ts";', ["./a.ts"]],
    ["dynamic import", 'async () => await import("./a.ts");', ["./a.ts"]],
    ["typeof import", 'let m: typeof import("./a.ts");', ["./a.ts"]],
    ["import type node", 'type A = import("./a.ts").A;', ["./a.ts"]],
    ["import equals require", 'import a = require("./a.ts");', ["./a.ts"]],
    ["require call", 'const a = require("./a.ts");', ["./a.ts"]],
    ["non-literal import and require", "import(name); require(`./${name}.ts`);", [null, null]],
    ["no dependency", 'export const a = "./a.ts"; // import "./b.ts"', []],
  ];
  for (const [name, source, expected] of forms) {
    test(name, () => assert.deepEqual(specifiers(source), expected));
  }
});

describe("layer rules", () => {
  const unit = (layer: Layer, component: string = layer): Unit => ({ layer, component });
  const cases: [string, Unit, Unit, boolean][] = [
    ["same component", unit("engines", "diff"), unit("engines", "diff"), true],
    ["downward", unit("manager"), unit("access", "index"), true],
    ["utility to utility", unit("utilities"), unit("utilities"), true],
    ["client to access", unit("clients"), unit("access", "index"), false],
    ["engine to engine", unit("engines", "diff"), unit("engines", "analysis"), false],
    ["access to access", unit("access", "index"), unit("access", "repository"), false],
    ["upward", unit("access", "index"), unit("engines", "diff"), false],
    ["contracts importing out", unit("contracts"), unit("utilities"), false],
  ];
  for (const [name, from, to, expected] of cases) {
    test(`${name}: ${expected ? "allowed" : "forbidden"}`, () => assert.equal(isAllowed(from, to), expected));
  }
});

describe("src architecture", () => {
  test("the layer map lists every src file exactly once", () => {
    assert.deepEqual(
      [...mapped].sort(),
      files,
      "LAYERS and src/**/*.ts differ: give each new file a layer and component, and remove deleted files",
    );
  });

  test("every dependency is a literal that resolves, and builtins use node:", () => {
    assert.deepEqual(nonLiteral, [], "import()/require() needs a string literal, or the dependency cannot be checked");
    assert.deepEqual(unresolved, [], "relative specifiers must name an existing .ts file under src/");
    assert.deepEqual(bareBuiltins, [], "import Node builtins with the node: prefix");
  });

  test("no source file is left out of the index as minified", () => {
    assert.deepEqual(
      walkSources(join(ROOT, "src"), false).skipped.filter((s) => s.reason === "minified"),
      [],
    );
  });

  test("no new layer violations", () => {
    const added = [...violations].filter((v) => !BASELINE.includes(v)).sort();
    assert.deepEqual(added, [], `NEW layer violation, fix the dependency (do not list it):\n${added.join("\n")}`);
  });

  test("the baseline has no fixed violations", () => {
    const stale = BASELINE.filter((v) => !violations.has(v));
    assert.deepEqual(stale, [], `FIXED violation, delete it from BASELINE:\n${stale.join("\n")}`);
    assert.deepEqual(BASELINE, [...new Set(BASELINE)].sort(), "keep BASELINE sorted, without duplicates");
  });

  test("external packages are imported only where pinned", () => {
    const actual = Object.fromEntries(Object.entries(packages).map(([name, users]) => [name, [...users]]));
    assert.deepEqual(actual, PACKAGES, "the files importing an external package changed: check PACKAGES");
  });
});

test("the public tool contract matches the fixture", async (t) => {
  const env = { CODEGRAPH_HOME: tempDir(t), CODEGRAPH_BACKEND: "none" };
  const server = createServer(resolveConfig(tempDir(t), env, os.homedir()));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  assert.deepEqual(
    await client.listTools(),
    readJson(join(ROOT, "test", "fixtures", "tool-schemas.json")),
    "listTools() differs from test/fixtures/tool-schemas.json: this changes the PUBLIC TOOL CONTRACT. " +
      "If that is intended, edit the fixture by hand in the same change.",
  );
});
