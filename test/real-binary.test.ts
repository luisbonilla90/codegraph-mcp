// Golden tests against the real, pinned `graph` binary (upstream v0.1.0, macOS arm64).
// They pin what an MCP client actually receives for a known repo, sandbox included.
// Skipped when the binary is not installed at ~/.codegraph/bin/graph (or CODEGRAPH_TEST_REAL_BINARY)
// with the pinned hash. Run scripts/install-binary.sh once to enable them.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { PINNED_BINARY_SHA256, indexPathFor, resolveConfig } from "../src/config.ts";
import { callTool } from "../src/server.ts";
import { tempDir, writeSampleRepo } from "./helpers.ts";

const BINARY = process.env.CODEGRAPH_TEST_REAL_BINARY ?? join(os.homedir(), ".codegraph", "bin", "graph");

function skipReason(): string | false {
  if (process.platform !== "darwin" || process.arch !== "arm64") return "real binary is macOS arm64 only";
  if (!existsSync(BINARY)) return `real binary not installed at ${BINARY}`;
  const sha = createHash("sha256").update(readFileSync(BINARY)).digest("hex");
  return sha === PINNED_BINARY_SHA256 ? false : "installed binary does not match the pinned hash";
}

const skip = skipReason();

const f = (name: string, type: string, start: number, end: number, file?: string) =>
  file === undefined ? { name, type, start, end } : { name, type, start, end, file };

// Note: the real binary lists only top-level entities as file children (methods such as
// `run` live under their class), but relationship lookup finds nested entities too.
const GOLDEN: [string, Record<string, string>, unknown][] = [
  [
    "list_file_entities",
    { path: "src/app.py" },
    [f("os", "Import", 0, 0), f("Base", "Class", 1, 2), f("Child", "Class", 3, 4), f("helper", "Function", 5, 5)],
  ],
  [
    "list_file_entities",
    { path: "src/util.js" },
    [f("foo", "Function", 0, 0), f("bar", "Function", 1, 1), f("Shape", "Class", 2, 2), f("Circle", "Class", 3, 3)],
  ],
  [
    "list_file_entities",
    { path: "lib.rs" },
    [f("T", "Interface", 0, 0), f("S", "Struct", 1, 1), f("main", "Function", 2, 2), f("helper", "Function", 3, 3)],
  ],
  [
    "list_entity_relationships",
    { path: "src/app.py", name: "run" },
    [
      {
        type: "Call",
        source: f("run", "Function", 2, 2, "src/app.py"),
        target: f("helper", "Function", 5, 5, "src/app.py"),
        data: { call: "helper" },
      },
      {
        type: "Call",
        source: f("run", "Function", 4, 4, "src/app.py"),
        target: f("helper", "Function", 5, 5, "src/app.py"),
        data: { call: "helper" },
      },
    ],
  ],
  [
    "list_entity_relationships",
    { path: "src/app.py", name: "helper" },
    [
      {
        type: "Call",
        source: f("run", "Function", 2, 2, "src/app.py"),
        target: f("helper", "Function", 5, 5, "src/app.py"),
        data: { call: "helper" },
      },
      {
        type: "Call",
        source: f("run", "Function", 4, 4, "src/app.py"),
        target: f("helper", "Function", 5, 5, "src/app.py"),
        data: { call: "helper" },
      },
      {
        type: "Call",
        source: f("helper", "Function", 5, 5, "src/app.py"),
        target: f("os", "Import", 0, 0, "src/app.py"),
        data: { call: "os.getcwd" },
      },
    ],
  ],
  [
    "list_entity_relationships",
    { path: "src/app.py", name: "Base" },
    [
      {
        type: "Inheritance",
        source: f("Child", "Class", 3, 4, "src/app.py"),
        target: f("Base", "Class", 1, 2, "src/app.py"),
        data: { inheritance: "Base" },
      },
    ],
  ],
  [
    "list_entity_relationships",
    { path: "src/util.js", name: "Shape" },
    [
      {
        type: "Inheritance",
        source: f("Circle", "Class", 3, 3, "src/util.js"),
        target: f("Shape", "Class", 2, 2, "src/util.js"),
        data: { inheritance: "Shape" },
      },
    ],
  ],
  [
    "list_entity_relationships",
    { path: "src/util.js", name: "foo" },
    [
      {
        type: "Call",
        source: f("foo", "Function", 0, 0, "src/util.js"),
        target: f("bar", "Function", 1, 1, "src/util.js"),
        data: { call: "bar" },
      },
    ],
  ],
  [
    "list_entity_relationships",
    { path: "lib.rs", name: "helper" },
    [
      {
        type: "Call",
        source: f("main", "Function", 2, 2, "lib.rs"),
        target: f("helper", "Function", 3, 3, "lib.rs"),
        data: { call: "helper" },
      },
    ],
  ],
  ["list_entity_relationships", { path: "lib.rs", name: "S" }, []],
];

describe("real graph binary", { skip }, () => {
  function setup(t: Parameters<typeof tempDir>[0], env: Record<string, string> = {}) {
    const base = tempDir(t);
    const repo = join(base, "repo");
    writeSampleRepo(repo);
    const config = resolveConfig(
      repo,
      { CODEGRAPH_HOME: join(base, "home"), CODEGRAPH_BINARY: BINARY, ...env },
      process.platform,
      os.homedir(),
    );
    return { repo, config };
  }

  for (const sandbox of [true, false]) {
    test(`index output and golden query results (sandbox ${sandbox ? "on" : "off"})`, async (t) => {
      const { repo, config } = setup(t, sandbox ? {} : { CODEGRAPH_SANDBOX: "0" });
      assert.equal(config.useSandbox, sandbox);
      const indexed = await callTool(config, "index", {});
      assert.deepEqual(indexed, {
        content: [
          {
            type: "text",
            text: `Indexed.\nstdout: Graph of workspace ${repo} has 19 nodes and 7 links\nGraph saved successfully to ${indexPathFor(config)}\n\nstderr: `,
          },
        ],
      });
      for (const [name, args, expected] of GOLDEN) {
        assert.deepEqual(await callTool(config, name, args), {
          content: [{ type: "text", text: JSON.stringify(expected, null, 2) }],
        });
      }
      for (const path of [".hidden/secret.py", ".github/workflow.py"]) {
        assert.deepEqual(await callTool(config, "list_file_entities", { path }), {
          content: [{ type: "text", text: `File not found: ${path}` }],
          isError: true,
        });
      }
    });
  }

  test("index stores real repo paths, never view paths", async (t) => {
    const { repo, config } = setup(t);
    await callTool(config, "index", {});
    const raw = readFileSync(indexPathFor(config), "utf-8");
    assert.ok(!raw.includes("/views/"));
    const graph = JSON.parse(raw);
    assert.equal(graph.path, repo);
    const withPath = graph.nodes.filter((n: { path?: string }) => typeof n.path === "string");
    assert.ok(withPath.length > 0);
    for (const n of withPath) assert.ok(n.path === repo || n.path.startsWith(`${repo}/`), n.path);
  });

  test("results are identical across re-indexing (binary output order is not)", async (t) => {
    const { config } = setup(t);
    const runs: string[] = [];
    for (let i = 0; i < 3; i++) {
      await callTool(config, "index", {});
      const results = await Promise.all(GOLDEN.map(([name, args]) => callTool(config, name, args)));
      runs.push(JSON.stringify(results));
    }
    assert.equal(runs[1], runs[0]);
    assert.equal(runs[2], runs[0]);
  });
});
