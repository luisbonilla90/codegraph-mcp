import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type Config, indexPathFor } from "../src/config.ts";
import { SERVER_NAME, SERVER_VERSION, callTool, createServer } from "../src/server.ts";
import { closeStores } from "../src/stores.ts";
import { resetFreshness } from "../src/sync.ts";
import { type Behavior, configFor, installFakeBinary, tempDir, writeFiles, writeSampleRepo } from "./helpers.ts";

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

async function setup(t: TestContext, behavior: Behavior = {}) {
  const base = tempDir(t);
  const repo = join(base, "repo");
  writeSampleRepo(repo);
  const home = join(base, "home");
  const fake = installFakeBinary(home, behavior);
  const config = configFor(repo, home, fake);
  const client = await connect(t, config);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallResult;
  const text = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    assert.equal(r.content.length, 1);
    assert.equal(r.content[0].type, "text");
    return { text: r.content[0].text, isError: r.isError === true };
  };
  return { repo, home, fake, config, client, call, text };
}

const ok = (value: unknown) => ({ text: JSON.stringify(value, null, 2), isError: false });
const err = (message: string) => ({ text: message, isError: true });

// What the fake binary extracts from the sample repo (see test/helpers.ts).
const APP_ENTITIES = [
  { name: "os", type: "Import", start: 0, end: 0 },
  { name: "Base", type: "Class", start: 1, end: 1 },
  { name: "run", type: "Function", start: 2, end: 2 },
  { name: "Child", type: "Class", start: 3, end: 3 },
  { name: "run", type: "Function", start: 4, end: 4 },
  { name: "helper", type: "Function", start: 5, end: 5 },
];

const fn = (name: string, line: number, file: string) => ({ name, type: "Function", start: line, end: line, file });
const RUN_RELATIONSHIPS = [
  {
    type: "Call",
    source: fn("run", 2, "src/app.py"),
    target: fn("helper", 5, "src/app.py"),
    data: { call: "helper" },
  },
  {
    type: "Call",
    source: fn("run", 4, "src/app.py"),
    target: fn("helper", 5, "src/app.py"),
    data: { call: "helper" },
  },
];

const QUERIES: [string, Record<string, string>][] = [
  ["list_file_entities", { path: "src/app.py" }],
  ["list_file_entities", { path: "src/util.js" }],
  ["list_file_entities", { path: "lib.rs" }],
  ["list_entity_relationships", { path: "src/app.py", name: "run" }],
  ["list_entity_relationships", { path: "src/app.py", name: "helper" }],
  ["list_entity_relationships", { path: "src/app.py", name: "Base" }],
  ["list_entity_relationships", { path: "src/util.js", name: "Shape" }],
  ["list_entity_relationships", { path: "src/util.js", name: "foo" }],
  ["list_entity_relationships", { path: "lib.rs", name: "helper" }],
];

describe("MCP protocol surface", () => {
  test("server identity and capabilities", async (t) => {
    const { client } = await setup(t);
    assert.deepEqual(client.getServerVersion(), { name: SERVER_NAME, version: SERVER_VERSION });
    assert.deepEqual(client.getServerVersion(), { name: "mcp-server-codegraph", version: "0.4.0-hardened" });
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
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      },
      {
        name: "list_file_entities",
        description:
          "Provides a list of all entities within a specified file. Returns a list of entities, including their names, types (e.g., Function, Class, Import), and locations (start and end lines). Use this to explore the contents of a file.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "relative path of the file" } },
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
    assert.deepEqual(Object.keys(tool?.inputSchema.properties ?? {}), ["base", "maxItems"]);
    assert.deepEqual(tool?.inputSchema.required, undefined);
    for (const phrase of [
      "merge-base",
      "CODEGRAPH_BASE_BRANCH",
      "no fetch",
      "second index",
      "not detected",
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

  test("index reports the binary's stdout and stderr", async (t) => {
    const { text, repo, config } = await setup(t);
    assert.deepEqual(await text("index"), {
      text: `Indexed.\nstdout: fake-graph: indexing ${repo} -> ${indexPathFor(config)}\n\nstderr: fake-graph: warning\n`,
      isError: false,
    });
  });

  test("index ignores arguments", async (t) => {
    const { text } = await setup(t);
    assert.equal((await text("index", { unexpected: true })).isError, false);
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
    const { text: out } = await text("list_file_entities", { path: "lib.rs" });
    assert.equal(
      out,
      `[
  {
    "name": "T",
    "type": "Interface",
    "start": 0,
    "end": 0
  },
  {
    "name": "S",
    "type": "Class",
    "start": 1,
    "end": 1
  },
  {
    "name": "main",
    "type": "Function",
    "start": 2,
    "end": 2
  },
  {
    "name": "helper",
    "type": "Function",
    "start": 3,
    "end": 3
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
          source: { name: "Child", type: "Class", start: 3, end: 3, file: "src/app.py" },
          target: { name: "Base", type: "Class", start: 1, end: 1, file: "src/app.py" },
          data: { inheritance: "Base" },
        },
      ]),
    );
    assert.deepEqual(await text("list_entity_relationships", { path: "src/app.py", name: "os" }), ok([]));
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

  test("files in dot directories are never indexed", async (t) => {
    const { text } = await setup(t);
    await text("index");
    for (const path of [".hidden/secret.py", ".github/workflow.py"]) {
      assert.deepEqual(await text("list_file_entities", { path }), err(`File not found: ${path}`));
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
    const { text, fake } = await setup(t);
    await text("index");
    await text("list_file_entities", { path: "src/app.py" });
    fake.setBehavior({ mode: "fail" });
    const r = await text("index");
    assert.equal(r.isError, true);
    assert.match(r.text, /^Error: indexer failed: .*\nstderr: fake-graph: warning\nboom\n$/s);
    assert.deepEqual(await text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
  });

  test("tampered binary is refused at index time", async (t) => {
    const { config } = await setup(t);
    const client = await connect(t, { ...config, expectedSha256: "0".repeat(64) });
    const tampered = client;
    const r = (await client.callTool({ name: "index", arguments: {} })) as CallResult;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^Error: graph binary SHA-256 mismatch\./);
    const q = (await tampered.callTool({
      name: "list_file_entities",
      arguments: { path: "src/app.py" },
    })) as CallResult;
    assert.equal(q.isError, true);
    assert.match(q.content[0].text, /^Error: graph binary SHA-256 mismatch\./);
  });

  test("re-index reflects added, changed and deleted files (no stale cache)", async (t) => {
    const { text, repo } = await setup(t);
    await text("index");
    writeFiles(repo, { "src/new.py": "def fresh(): pass\n", "src/util.js": "function only() {}\n" });
    rmSync(join(repo, "lib.rs"));
    await text("index");
    assert.deepEqual(
      await text("list_file_entities", { path: "src/new.py" }),
      ok([{ name: "fresh", type: "Function", start: 0, end: 0 }]),
    );
    assert.deepEqual(
      await text("list_file_entities", { path: "src/util.js" }),
      ok([{ name: "only", type: "Function", start: 0, end: 0 }]),
    );
    assert.deepEqual(await text("list_file_entities", { path: "lib.rs" }), err("File not found: lib.rs"));
  });

  test("index of another repo in the same CODEGRAPH_HOME does not affect this one", async (t) => {
    const a = await setup(t);
    await a.text("index");
    const other = join(tempDir(t), "other");
    writeFiles(other, { "src/app.py": "def different(): pass\n" });
    const b = await connect(t, configFor(other, a.home, a.fake));
    await b.callTool({ name: "index", arguments: {} });
    assert.deepEqual(await a.text("list_file_entities", { path: "src/app.py" }), ok(APP_ENTITIES));
  });
});

describe("determinism and concurrency", () => {
  test("results are identical whatever order the binary emits nodes, children and links", async (t) => {
    const { text, fake } = await setup(t);
    await text("index");
    const baseline = await Promise.all(QUERIES.map(([name, args]) => text(name, args)));
    for (const seed of [1, 7, 42, 1234, 99999]) {
      fake.setBehavior({ shuffleSeed: seed });
      await text("index");
      const results = await Promise.all(QUERIES.map(([name, args]) => text(name, args)));
      assert.deepEqual(results, baseline, `seed ${seed}`);
    }
  });

  test("dangling links in the binary output are ignored", async (t) => {
    // The fake adds a Call link from the first entity it parses (trait T in lib.rs) to a missing node.
    const { text } = await setup(t, { dangling: true });
    await text("index");
    assert.deepEqual(await text("list_entity_relationships", { path: "lib.rs", name: "T" }), ok([]));
  });

  test("concurrent index calls all succeed and leave a valid index", async (t) => {
    const { text } = await setup(t, { delayMs: 50 });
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

  test("queries during a re-index see the old or the new index, never a broken one", async (t) => {
    const { text, fake, repo } = await setup(t);
    await text("index");
    const before = (await text("list_file_entities", { path: "src/app.py" })).text;
    writeFiles(repo, { "src/app.py": "def replaced(): pass\n" });
    fake.setBehavior({ delayMs: 400 });

    let done = false;
    const indexing = text("index").finally(() => {
      done = true;
    });
    const seen = new Set<string>();
    while (!done) {
      const r = await text("list_file_entities", { path: "src/app.py" });
      assert.equal(r.isError, false, r.text);
      seen.add(r.text);
      await new Promise((res) => setTimeout(res, 5));
    }
    assert.equal((await indexing).isError, false);
    const after = (await text("list_file_entities", { path: "src/app.py" })).text;
    assert.deepEqual(JSON.parse(after), [{ name: "replaced", type: "Function", start: 0, end: 0 }]);
    for (const s of seen) assert.ok(s === before || s === after, `unexpected intermediate result: ${s}`);
    assert.ok(seen.has(before), "queries ran while indexing");
  });
});

describe("graph tools over an embedded store", () => {
  test("index summary, queries, depth defaults and argument errors", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const home = join(base, "home");
    const fake = installFakeBinary(home);
    const config = configFor(repo, home, fake, { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    const client = await connect(t, config);
    const text = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as CallResult;
      return { text: r.content[0].text, isError: r.isError === true };
    };

    const indexed = await text("index");
    assert.equal(indexed.isError, false);
    assert.match(indexed.text, /^Indexed \(forced\) in \d+ms: files=\? entities=\?\nGraph store: nodes=\d+ /);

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

  test("missing arguments are reported as invalid arguments", async (t) => {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const home = join(base, "home");
    const fake = installFakeBinary(home);
    const config = configFor(repo, home, fake, { CODEGRAPH_BACKEND: "ladybug" });
    t.after(() => closeStores());
    const r = await callTool(config, "find_entity", undefined);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^Error: Invalid arguments for find_entity/);
  });
});
