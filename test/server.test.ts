import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { indexPathFor } from "../src/access/index-access.ts";
import { SERVER_NAME, SERVER_VERSION, callTool, createServer } from "../src/clients/server.ts";
import { resetFreshness } from "../src/managers/sync.ts";
import type { Config } from "../src/utilities/config.ts";
import { bodyOf, configFor, tempDir, writeFiles, writeSampleRepo } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];
type CallResult = { content: { type: string; text: string }[]; isError?: boolean };

async function connect(t: TestContext, config: Config): Promise<Client> {
  const server = createServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  return client;
}

async function setup(t: TestContext) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const config = configFor(repo, home);
  const client = await connect(t, config);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallResult;
  const text = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    assert.equal(r.content.length, 1);
    assert.equal(r.content[0].type, "text");
    return { text: bodyOf(r.content[0].text), isError: r.isError === true };
  };
  return { repo, home, config, client, call, text };
}

const ok = (value: unknown) => ({ text: JSON.stringify(value, null, 2), isError: false });
const err = (message: string) => ({ text: message, isError: true });

// What the builtin indexer extracts from the sample repo (see test/helpers.ts).
const APP_ENTITIES = [
  { name: "Base", type: "Class", start: 1, end: 2 },
  { name: "Child", type: "Class", start: 3, end: 4 },
  { name: "helper", type: "Function", start: 5, end: 5 },
];

const ref = (name: string, type: string, start: number, end: number) => ({
  name,
  type,
  start,
  end,
  file: "src/app.py",
});
const BASE_RUN = ref("run", "Method", 2, 2);
const CHILD_RUN = ref("run", "Method", 4, 4);
const HELPER = ref("helper", "Function", 5, 5);
const RUN_RELATIONSHIPS = [
  { type: "Call", source: BASE_RUN, target: HELPER, data: { count: 1, line: 2 } },
  { type: "Call", source: CHILD_RUN, target: HELPER, data: { count: 1, line: 4 } },
  { type: "Override", source: CHILD_RUN, target: BASE_RUN, data: { count: 1 } },
];

const jsRef = (name: string, line: number) => ({
  name,
  type: "Function",
  start: line,
  end: line,
  file: "src/util.js",
});
const FOO_CALLS_BAR = { type: "Call", source: jsRef("foo", 0), target: jsRef("bar", 1), data: { count: 1, line: 0 } };

const INDEX_SUMMARY =
  /^Indexed\.\nstdout: files=2 entities=9 Call=3 Reference=0 Inheritance=2 Implementation=0 Override=1 Import=0 MayCall=0 unresolvedCalls=0 externalCalls=1 skipped=0 ms=\d+\nstderr: $/;

const QUERIES: [string, Record<string, string>][] = [
  ["list_file_entities", { path: "src/app.py" }],
  ["list_file_entities", { path: "src/util.js" }],
  ["list_entity_relationships", { path: "src/app.py", name: "run" }],
  ["list_entity_relationships", { path: "src/app.py", name: "helper" }],
  ["list_entity_relationships", { path: "src/app.py", name: "Base" }],
  ["list_entity_relationships", { path: "src/util.js", name: "Shape" }],
  ["list_entity_relationships", { path: "src/util.js", name: "foo" }],
];

const WORKTREE = {
  type: "string",
  description:
    "absolute path of a registered git worktree of this repo (default: the configured root). The first line `codegraph: {...}` names the root examined; without that line, the worktree was not examined.",
};

describe("MCP protocol surface", () => {
  test("server identity and capabilities", async (t) => {
    const { client } = await setup(t);
    assert.deepEqual(client.getServerVersion(), { name: SERVER_NAME, version: SERVER_VERSION });
    assert.deepEqual(client.getServerVersion(), { name: "codegraph-mcp", version: "0.4.0" });
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
  });

  test("graph tools follow the original three, which keep their exact schemas", async (t) => {
    const { client } = await setup(t);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.slice(3).map((tool) => tool.name),
      ["find_entity", "impact", "dependencies", "estimate_change", "tests_for", "cypher_read", "diff_vs_base"],
    );
    assert.deepEqual(tools.slice(0, 3), [
      {
        name: "index",
        description: "Indexes the codebase to create a graph of entities and relationships.",
        inputSchema: { type: "object", properties: { worktree: WORKTREE }, required: [], additionalProperties: false },
      },
      {
        name: "list_file_entities",
        description:
          "Provides a list of all entities within a specified file. Returns a list of entities, including their names, types (e.g., Function, Class, Import), and locations (start and end lines). Use this to explore the contents of a file.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "relative path of the file" }, worktree: WORKTREE },
          required: ["path"],
          additionalProperties: false,
          $schema: "http://json-schema.org/draft-07/schema#",
        },
      },
      {
        name: "list_entity_relationships",
        description:
          "Lists the relationships (Calls, Inheritance, Implementations) of a specify entity. Returns details about the related entities (source and target) and the type of relationship. Use this to understand how an entity interacts with other parts of the code.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "relative path of the file entity appears in" },
            name: { type: "string", description: "name of entity" },
            worktree: WORKTREE,
          },
          required: ["path", "name"],
          additionalProperties: false,
          $schema: "http://json-schema.org/draft-07/schema#",
        },
      },
    ]);
  });

  test("diff_vs_base is listed with a bounded schema and documents its limits", async (t) => {
    const { client } = await setup(t);
    const tool = (await client.listTools()).tools.find((x) => x.name === "diff_vs_base");
    assert.deepEqual(Object.keys(tool?.inputSchema.properties ?? {}), ["base", "maxItems", "worktree"]);
    assert.deepEqual(tool?.inputSchema.required, undefined);
    for (const phrase of [
      "merge-base",
      "CODEGRAPH_BASE_BRANCH",
      "no fetch",
      "second index",
      "entities.modified: signature or body",
      "only as a modified file",
      "side effects",
    ]) {
      assert.ok(tool?.description?.includes(phrase), phrase);
    }
  });

  test("unknown tool", async (t) => {
    const { text } = await setup(t);
    assert.deepEqual(await text("nope"), err("Unknown tool: nope"));
  });
});

describe("tools", () => {
  test("queries before indexing index first instead of failing", async (t) => {
    const { text } = await setup(t);
    assert.deepEqual(await text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
    resetFreshness();
    assert.deepEqual(
      await text("list_entity_relationships", { path: "src/app.py", name: "run" }),
      ok(RUN_RELATIONSHIPS),
    );
  });

  test("queries see a modified source without calling index", async (t) => {
    const { text, repo } = await setup(t);
    assert.equal((await text("list_file_entities", { path: "src/util.js" })).isError, false);
    writeFiles(repo, { "src/util.js": "function only() {}\n" });
    resetFreshness();
    assert.deepEqual(
      await text("list_file_entities", { path: "src/util.js" }),
      ok([{ name: "only", type: "Function", start: 0, end: 0 }]),
    );
    writeFiles(repo, { "src/util.js": "function again() {}\nfunction more() {}\n" });
    resetFreshness();
    const rels = await text("list_entity_relationships", { path: "src/util.js", name: "more" });
    assert.deepEqual(rels, ok([]));
    assert.deepEqual(
      await text("list_file_entities", { path: "src/util.js" }),
      ok([
        { name: "again", type: "Function", start: 0, end: 0 },
        { name: "more", type: "Function", start: 1, end: 1 },
      ]),
    );
  });

  test("index reports the indexer's summary and syntax errors", async (t) => {
    const { text, repo } = await setup(t);
    const clean = await text("index");
    assert.equal(clean.isError, false);
    assert.match(clean.text, INDEX_SUMMARY);
    writeFiles(repo, { "bad.ts": "function (\n" });
    assert.match((await text("index")).text, /\nstderr: syntax error in bad\.ts: /);
  });

  test("index text is exactly the stdout/stderr summary, one line per syntax error", async (t) => {
    const { text, repo } = await setup(t);
    writeFiles(repo, { "bad.ts": "function (\n" });
    const out = (await text("index")).text.replace(/ms=\d+/, "ms=N");
    assert.match(
      out,
      /^Indexed\.\nstdout: files=3 entities=9 Call=3 Reference=0 Inheritance=2 Implementation=0 Override=1 Import=0 MayCall=0 unresolvedCalls=0 externalCalls=1 skipped=0 ms=N\nstderr: (syntax error in bad\.ts: [^\n]+\n?)+$/,
    );
  });

  test("index rejects unknown arguments", async (t) => {
    const { text } = await setup(t);
    const r = await text("index", { unexpected: true });
    assert.equal(r.isError, true);
    assert.ok(r.text.startsWith("Error: Invalid arguments for index: "), r.text);
  });

  test("list_file_entities: exact output", async (t) => {
    const { text } = await setup(t);
    await text("index");
    assert.deepEqual(await text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
    assert.deepEqual(
      await text("list_file_entities", { path: "src/util.js" }),
      ok([
        { name: "foo", type: "Function", start: 0, end: 0 },
        { name: "bar", type: "Function", start: 1, end: 1 },
        { name: "Shape", type: "Class", start: 2, end: 2 },
        { name: "Circle", type: "Class", start: 3, end: 3 },
      ]),
    );
  });

  test("list_file_entities: text is pretty-printed JSON with 2-space indent", async (t) => {
    const { text } = await setup(t);
    await text("index");
    const { text: out } = await text("list_file_entities", { path: "src/app.py" });
    assert.equal(
      out,
      `[
  {
    "name": "Base",
    "type": "Class",
    "start": 1,
    "end": 2
  },
  {
    "name": "Child",
    "type": "Class",
    "start": 3,
    "end": 4
  },
  {
    "name": "helper",
    "type": "Function",
    "start": 5,
    "end": 5
  }
]`,
    );
  });

  test("list_entity_relationships: exact output, all same-named entities", async (t) => {
    const { text } = await setup(t);
    await text("index");
    assert.deepEqual(
      await text("list_entity_relationships", { path: "src/app.py", name: "run" }),
      ok(RUN_RELATIONSHIPS),
    );
    assert.deepEqual(
      await text("list_entity_relationships", { path: "src/app.py", name: "Base" }),
      ok([
        {
          type: "Inheritance",
          source: ref("Child", "Class", 3, 4),
          target: ref("Base", "Class", 1, 2),
          data: { count: 1 },
        },
      ]),
    );
    assert.deepEqual(
      await text("list_entity_relationships", { path: "src/util.js", name: "bar" }),
      ok([FOO_CALLS_BAR]),
    );
  });

  test("not-found results carry no 'Error:' prefix", async (t) => {
    const { text } = await setup(t);
    await text("index");
    assert.deepEqual(await text("list_file_entities", { path: "nope.py" }), err("File not found: nope.py"));
    assert.deepEqual(
      await text("list_entity_relationships", { path: "nope.py", name: "x" }),
      err("File not found: nope.py"),
    );
    assert.deepEqual(
      await text("list_entity_relationships", { path: "src/app.py", name: "nope" }),
      err("Entity not found: nope in src/app.py"),
    );
  });

  test("files in dot directories and unsupported files are never indexed", async (t) => {
    const { text } = await setup(t);
    await text("index");
    for (const [path, reason] of [
      [".hidden/secret.py", "excluded directory"],
      [".github/workflow.py", "excluded directory"],
      ["README.md", "language not supported"],
      [".env", "language not supported"],
    ]) {
      assert.deepEqual(await text("list_file_entities", { path }), err(`Not indexed: ${path} (${reason})`));
    }
  });

  test("invalid arguments", async (t) => {
    const { text } = await setup(t);
    await text("index");
    for (const [name, args] of [
      ["list_file_entities", {}],
      ["list_file_entities", { path: 1 }],
      ["list_entity_relationships", { path: "src/app.py" }],
      ["list_entity_relationships", { path: "src/app.py", name: 3 }],
    ] as const) {
      const r = await text(name, args);
      assert.equal(r.isError, true);
      assert.ok(r.text.startsWith(`Error: Invalid arguments for ${name}: `), r.text);
    }
  });

  test("index failure is reported as a tool error and keeps the previous index", async (t) => {
    const { text, repo, config } = await setup(t);
    await text("index");
    const previous = readFileSync(indexPathFor(config), "utf-8");
    renameSync(repo, `${repo}.away`);
    assert.deepEqual(await text("index"), err(`Error: Not a directory: ${repo}`));
    assert.equal(readFileSync(indexPathFor(config), "utf-8"), previous);
    renameSync(`${repo}.away`, repo);
    assert.deepEqual(await text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
  });

  for (const backend of ["none", "ladybug"]) {
    test(`index on a missing path or a file (backend ${backend}) creates nothing`, async (t) => {
      const base = tempDir(t);
      writeFiles(base, { "file.txt": "x\n" });
      for (const target of [join(base, "nope"), join(base, "file.txt")]) {
        const config = configFor(target, join(base, "home"), { CODEGRAPH_BACKEND: backend });
        const r = await callTool(config, "index", {});
        assert.deepEqual(r, { content: [{ type: "text", text: `Error: Not a directory: ${target}` }], isError: true });
      }
      assert.equal(existsSync(join(base, "home")), false);
    });
  }

  test("re-index reflects added, changed and deleted files (no stale cache)", async (t) => {
    const { text, repo } = await setup(t);
    await text("index");
    writeFiles(repo, { "src/new.py": "def fresh(): pass\n", "src/util.js": "function only() {}\n" });
    rmSync(join(repo, "src/app.py"));
    await text("index");
    assert.deepEqual(
      await text("list_file_entities", { path: "src/new.py" }),
      ok([{ name: "fresh", type: "Function", start: 0, end: 0 }]),
    );
    assert.deepEqual(
      await text("list_file_entities", { path: "src/util.js" }),
      ok([{ name: "only", type: "Function", start: 0, end: 0 }]),
    );
    assert.deepEqual(await text("list_file_entities", { path: "src/app.py" }), err("File not found: src/app.py"));
  });

  test("index of another repo in the same CODEGRAPH_HOME does not affect this one", async (t) => {
    const a = await setup(t);
    await a.text("index");
    const other = join(tempDir(t), "other");
    writeFiles(other, { "src/app.py": "def different(): pass\n" });
    const b = await connect(t, configFor(other, a.home));
    await b.callTool({ name: "index", arguments: {} });
    assert.deepEqual(await a.text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
  });
});

describe("determinism and concurrency", () => {
  test("re-indexing an unchanged repo gives identical results", async (t) => {
    const { text } = await setup(t);
    await text("index");
    const baseline = await Promise.all(QUERIES.map(([name, args]) => text(name, args)));
    await text("index");
    assert.deepEqual(await Promise.all(QUERIES.map(([name, args]) => text(name, args))), baseline);
  });

  test("concurrent index calls all succeed and leave a valid index", async (t) => {
    const { text } = await setup(t);
    const results = await Promise.all(Array.from({ length: 5 }, () => text("index")));
    for (const r of results) assert.equal(r.isError, false);
    assert.deepEqual(await text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
  });

  test("many concurrent queries return identical results", async (t) => {
    const { text } = await setup(t);
    await text("index");
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => text(...(QUERIES[i % QUERIES.length] as [string, Record<string, string>]))),
    );
    results.forEach((r, i) => {
      assert.deepEqual(r, results[i % QUERIES.length]);
      assert.equal(r.isError, false);
    });
  });

  test("queries issued around a re-index see the old or the new index, never a broken one", async (t) => {
    const { text, repo } = await setup(t);
    await text("index");
    const query = () => text("list_file_entities", { path: "src/app.py" });
    const before = (await query()).text;
    writeFiles(repo, { "src/app.py": "def replaced(): pass\n" });
    const [indexed, ...results] = await Promise.all([text("index"), ...Array.from({ length: 20 }, query)]);
    assert.equal(indexed.isError, false);
    const after = (await query()).text;
    assert.deepEqual(JSON.parse(after), [{ name: "replaced", type: "Function", start: 0, end: 0 }]);
    for (const r of results) {
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text === before || r.text === after, `unexpected intermediate result: ${r.text}`);
    }
  });
});

describe("graph tools over an embedded store", () => {
  test("index summary, queries, depth defaults and argument errors", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const home = join(base, "home");
    const config = configFor(repo, home, { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    const client = await connect(t, config);
    const text = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as CallResult;
      return { text: bodyOf(r.content[0].text), isError: r.isError === true };
    };

    const indexed = await text("index");
    assert.equal(indexed.isError, false);
    assert.match(indexed.text, /^Indexed \(forced\) in \d+ms: files=2 entities=9\nGraph store: nodes=13 /);
    assert.match(indexed.text, /\nGraph store: nodes=13( [A-Z_]+=\d+)+$/);

    const found = await text("find_entity", { name: "run" });
    assert.equal(found.isError, false);
    assert.match(found.text, /run/);
    const target = { path: "src/app.py", name: "helper" };
    for (const tool of ["impact", "dependencies", "tests_for"]) {
      const r = await text(tool, target);
      assert.equal(r.isError, false, `${tool}: ${r.text}`);
    }
    const est = await text("estimate_change", { targets: [target] });
    assert.equal(est.isError, false, est.text);
    assert.match(est.text, /"size"/);
    const cy = await text("cypher_read", { query: "MATCH (n:CodeNode {repo: $repo}) RETURN count(n) AS c" });
    assert.equal(cy.isError, false, cy.text);
    const cyParams = await text("cypher_read", {
      query: "MATCH (n:CodeNode {repo: $repo}) WHERE n.name = $n RETURN n.name AS name",
      params: { n: "helper" },
    });
    assert.equal(cyParams.isError, false, cyParams.text);
    assert.match(cyParams.text, /helper/);
    const unsafe = await text("cypher_read", { query: "MATCH (n) SET n.x = 1" });
    assert.equal(unsafe.isError, true);
    assert.equal((await text("impact", { path: "src/none.py" })).isError, true);
  });

  test("a call on an untyped receiver shows as MayCall and as a possible caller", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeFiles(repo, {
      "src/gate.js": "export class Gate { acquire() {} }\n",
      "src/job.js": "export function job(gate) { gate.acquire(); }\n",
    });
    const config = configFor(repo, join(base, "home"), { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    resetFreshness();
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await callTool(config, name, args)).content[0].text);
    const impacted = await call("impact", { path: "src/gate.js", name: "Gate.acquire" });
    assert.deepEqual(impacted.possibleCallers, {
      total: 1,
      truncated: false,
      items: [{ file: "src/job.js", qname: "job", line: 0, calls: ["Gate.acquire"], candidates: 1 }],
    });
    const rels = await call("list_entity_relationships", { path: "src/job.js", name: "job" });
    assert.deepEqual(
      rels.map((r: { type: string; data: unknown }) => [r.type, r.data]),
      [["MayCall", { count: 1, line: 0, candidates: 1 }]],
    );
  });

  test("missing arguments are reported as invalid arguments", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const home = join(base, "home");
    const config = configFor(repo, home, { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    const r = await callTool(config, "find_entity", undefined);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^Error: Invalid arguments for find_entity/);
  });
});

describe("graph tool dispatch", () => {
  const target = { path: "src/app.py", name: "helper" };
  const GRAPH_CALLS: [string, Record<string, unknown>][] = [
    ["find_entity", { name: "run" }],
    ["impact", target],
    ["dependencies", target],
    ["estimate_change", { targets: [target] }],
    ["tests_for", target],
    ["cypher_read", { query: "MATCH (n:CodeNode {repo: $repo}) RETURN n.name AS name" }],
  ];

  function repoAt(t: TestContext, files?: Record<string, string>) {
    const base = tempDir(t);
    const repo = join(base, "repo");
    if (files) writeFiles(repo, files);
    else writeSampleRepo(repo);
    return { repo, home: join(base, "home") };
  }

  test("without a store every graph tool says so and indexes nothing; invalid arguments win", async (t) => {
    const { repo, home } = repoAt(t);
    const config = configFor(repo, home);
    for (const [name, args] of GRAPH_CALLS) {
      assert.deepEqual(await callTool(config, name, args), {
        content: [
          {
            type: "text",
            text: "Error: Graph store disabled (CODEGRAPH_BACKEND=none): unset it or set CODEGRAPH_BACKEND=ladybug to enable the graph tools.",
          },
        ],
        isError: true,
      });
      const bad = await callTool(config, name, { depth: 0, targets: [] });
      assert.equal(bad.isError, true);
      assert.ok(bad.content[0].text.startsWith(`Error: Invalid arguments for ${name}: `), bad.content[0].text);
    }
    assert.equal(existsSync(home), false);
  });

  test("a graph tool on a fresh home indexes, loads the store, then answers", async (t) => {
    const { repo, home } = repoAt(t);
    const config = configFor(repo, home, { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    resetFreshness();
    const events: string[] = [];
    const logger = { level: "debug" as const, event: (_l: string, e: string) => void events.push(e), close() {} };
    const r = await callTool(config, "find_entity", { name: "run" }, { store: (c) => openStore(c, logger), logger });
    assert.notEqual(r.isError, true);
    assert.deepEqual(events, ["tool.call", "index.build", "store.open", "store.reload", "sync", "tool.result"]);
  });

  test("default depths: impact 3, dependencies 2, estimate_change 3", async (t) => {
    // f0 -> f1 -> ... -> f6
    const chain = Array.from({ length: 6 }, (_, i) => `function f${i}() { return f${i + 1}(); }`);
    const { repo, home } = repoAt(t, { "src/chain.js": `${chain.join("\n")}\nfunction f6() { return 1; }\n` });
    const config = configFor(repo, home, { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    resetFreshness();
    const cases: [string, Record<string, unknown>, number][] = [
      ["impact", { path: "src/chain.js", name: "f6" }, 3],
      ["dependencies", { path: "src/chain.js", name: "f0" }, 2],
      ["estimate_change", { targets: [{ path: "src/chain.js", name: "f6" }] }, 3],
    ];
    for (const [name, args, depth] of cases) {
      const run = async (extra: Record<string, unknown>) => {
        const r = await callTool(config, name, { ...args, ...extra });
        assert.notEqual(r.isError, true, r.content[0].text);
        return r.content[0].text;
      };
      const byDefault = await run({});
      assert.equal(byDefault, await run({ depth }), name);
      assert.notEqual(byDefault, await run({ depth: depth - 1 }), name);
      assert.notEqual(byDefault, await run({ depth: depth + 1 }), name);
    }
  });
});
