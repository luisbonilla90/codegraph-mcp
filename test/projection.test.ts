import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CORE_REL_TYPES,
  buildProjection,
  chunks,
  groupBy,
  moduleOf,
  nodeLabel,
  nodeProperties,
  projectionStats,
  relType,
} from "../src/access/graph-store/projection.ts";
import type { Graph } from "../src/contracts/graph.ts";

describe("projection helpers", () => {
  test("relType maps index link types and normalizes unknown ones", () => {
    assert.equal(relType("Call"), "CALLS");
    assert.equal(relType("Override"), "OVERRIDES");
    assert.equal(relType("MayCall"), "MAY_CALL");
    assert.ok(CORE_REL_TYPES.includes("MAY_CALL"));
    assert.equal(relType("ImportSource"), "IMPORTS_FROM");
    assert.equal(relType("someWeird-type"), "SOME_WEIRD_TYPE");
    assert.equal(relType("9lives"), "_9LIVES");
    assert.equal(relType(undefined), "RELATED_TO");
  });

  test("nodeLabel whitelists labels", () => {
    assert.equal(nodeLabel("Method"), "Method");
    assert.equal(nodeLabel("Evil`) DETACH DELETE n //"), "Entity");
    assert.equal(nodeLabel(undefined), "Entity");
  });

  test("moduleOf", () => {
    assert.equal(moduleOf("index.ts"), ".");
    assert.equal(moduleOf("lib/a.ts"), "lib");
    assert.equal(moduleOf("src/a.ts"), "src");
    assert.equal(moduleOf("src/api/a.ts"), "src/api");
    assert.equal(moduleOf("packages/core/src/a.ts"), "packages/core");
    // A container below a top-level project folder splits that folder into modules.
    assert.equal(moduleOf("queue_manager/src/fetcher/a.js"), "queue_manager/src/fetcher");
    assert.equal(moduleOf("queue_manager/src/a.js"), "queue_manager");
    assert.equal(moduleOf("queue_manager/tests/fetcher/a.test.js"), "queue_manager");
    assert.equal(moduleOf("a/b/src/c/x.ts"), "a/b/src/c");
    // Containers deeper than the top levels are ignored.
    assert.equal(moduleOf("a/b/c/src/d/x.ts"), "a");
  });

  test("nodeProperties keeps scalars and homogeneous lists, never content/children", () => {
    const props = nodeProperties(
      {
        id: "x",
        name: "f",
        type: "Function",
        data: {
          children: ["a"],
          content: "secret()",
          sigHash: "0123456789abcdef",
          bodyHash: "fedcba9876543210",
          start: 1,
          cc: 2,
          flags: ["a", "b"],
          mixed: [1, "a"],
          obj: { a: 1 },
        },
      },
      "repo",
      "src/a.ts",
    );
    assert.deepEqual(props, {
      id: "x",
      repo: "repo",
      kind: "Function",
      name: "f",
      file: "src/a.ts",
      module: "src",
      qname: "f",
      start: 1,
      cc: 2,
      flags: ["a", "b"],
    });
    assert.deepEqual(nodeProperties({ id: "d", name: "src/api", type: "Folder" }, "r", undefined), {
      id: "d",
      repo: "r",
      kind: "Folder",
      name: "src/api",
      module: "src/api",
    });
    assert.equal(nodeProperties({ id: "u" }, "r", undefined).kind, "Unknown");
  });

  test("groupBy sorts keys and keeps item order; chunks splits", () => {
    assert.deepEqual(
      groupBy(["b1", "a1", "b2"], (s) => s[0]),
      [
        ["a", ["a1"]],
        ["b", ["b1", "b2"]],
      ],
    );
    assert.deepEqual([...chunks([1, 2, 3], 2)], [[1, 2], [3]]);
  });
});

describe("buildProjection", () => {
  const graph: Graph & { path: string; generator: string } = {
    path: "/r",
    generator: "g",
    nodes: [
      { id: "root", name: "", type: "Folder", data: { children: ["f1", "f2"] } },
      { id: "f1", name: "a.ts", type: "File", parent_id: "root", data: { children: ["e1"], isTest: false } },
      { id: "f2", name: "b.ts", type: "File", parent_id: "root", data: { children: [] } },
      { id: "e1", name: "foo", type: "Function", parent_id: "f1", file_id: "f1", data: { qname: "foo", content: "x" } },
    ],
    links: [
      { source_id: "e1", target_id: "e1", type: "Call", data: { count: 2, nested: { x: 1 } } },
      { source_id: "e1", target_id: "missing", type: "Call" },
    ],
  };

  test("nodes with labels and history, relationships by type, co-changes, roots and meta", () => {
    const p = buildProjection(graph, "r1", {
      head: "abc",
      files: new Map([["a.ts", { commits: 3, churn: 10, authors: 1, lastChange: 5 }]]),
      coChanges: [
        { a: "a.ts", b: "b.ts", count: 4 },
        { a: "a.ts", b: "gone.ts", count: 9 },
      ],
    });
    assert.deepEqual(projectionStats(p), { nodes: 4, relationships: { CALLS: 1, CONTAINS: 3, CO_CHANGES: 1 } });
    assert.deepEqual(p.nodes[1], {
      label: "File",
      props: {
        id: "f1",
        repo: "r1",
        kind: "File",
        name: "a.ts",
        file: "a.ts",
        module: ".",
        isTest: false,
        commits: 3,
        churn: 10,
        authors: 1,
        lastChange: 5,
      },
    });
    assert.equal(p.nodes[2].props.commits, 0, "files without history get zeros");
    assert.equal(p.nodes[3].props.content, undefined);
    assert.equal(p.nodes[3].props.isTest, false, "entities inherit isTest from their file");
    assert.deepEqual(
      p.rels.filter((r) => r.type === "CALLS"),
      [{ type: "CALLS", s: "e1", t: "e1", p: { count: 2 } }],
    );
    assert.deepEqual(p.roots, ["root"]);
    assert.deepEqual(p.meta, { path: "/r", head: "abc", generator: "g", stats: "{}" });
  });

  test("without history: no git properties, null head", () => {
    const p = buildProjection({ ...graph, stats: { files: 2 } }, "r1");
    assert.equal(p.nodes[1].props.commits, undefined);
    assert.deepEqual(p.meta, { path: "/r", head: null, generator: "g", stats: '{"files":2}' });
    assert.deepEqual(buildProjection({ generator: "g", nodes: [], links: [] }, "e").meta.path, null);
  });
});
