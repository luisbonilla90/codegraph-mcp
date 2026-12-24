import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { loadGraph } from "../src/access/index-access.ts";
import { NotFoundError } from "../src/contracts/errors.ts";
import type { Graph, GraphNode } from "../src/contracts/graph.ts";
import { listEntityRelationships, listFileEntities } from "../src/engines/analysis/graph.ts";
import { tempDir } from "./helpers.ts";

// Hand-built graph in the index format:
//   a.py: class A (1-5) { method run (2-3) }, class B (6-9) { method run (7-8) }, def helper (10-11), import os (0)
//   b.py: def main (0-2), def run (3-4)
function node(id: string, name: string, type: string, fileId: string, start?: number, end?: number): GraphNode {
  const data: GraphNode["data"] = { children: [] };
  if (start !== undefined) data.start = start;
  if (end !== undefined) data.end = end;
  return { id, name, type, file_id: fileId, data };
}

function sampleGraph(): Graph {
  const fileA: GraphNode = {
    id: "fa",
    name: "a.py",
    type: "File",
    file_id: "fa",
    path: "/repo/a.py",
    data: { children: ["helper", "B", "os", "A", "missing-child", "nameless"] },
  };
  const fileB: GraphNode = {
    id: "fb",
    name: "b.py",
    type: "File",
    file_id: "fb",
    path: "/repo/b.py",
    data: { children: ["main", "brun"] },
  };
  return {
    nodes: [
      { id: "root", name: "", type: "Folder", file_id: "root", data: { children: ["fa", "fb"] } },
      fileA,
      fileB,
      node("A", "A", "Class", "fa", 1, 5),
      node("arun", "run", "Function", "fa", 2, 3),
      node("B", "B", "Class", "fa", 6, 9),
      node("brunA", "run", "Function", "fa", 7, 8),
      node("helper", "helper", "Function", "fa", 10, 11),
      node("os", "os", "Import", "fa", 0, 0),
      { id: "nameless", type: "Function", file_id: "fa", data: { start: 12, end: 12 } },
      node("main", "main", "Function", "fb", 0, 2),
      node("brun", "run", "Function", "fb", 3, 4),
      { id: "folderlike", name: "a.py", type: "Folder", file_id: "folderlike", data: { children: [] } },
    ],
    links: [
      { source_id: "arun", target_id: "helper", type: "Call", data: { call: "helper" } },
      { source_id: "brunA", target_id: "helper", type: "Call", data: { call: "helper" } },
      { source_id: "B", target_id: "A", type: "Inheritance", data: { inheritance: "A" } },
      { source_id: "brunA", target_id: "arun", type: "Call", data: { call: "run" } },
      { source_id: "main", target_id: "arun", type: "Call", data: { call: "run" } },
      { source_id: "main", target_id: "brun", type: "Call", data: { call: "run" } },
      { source_id: "helper", target_id: "ghost", type: "Call", data: { call: "ghost" } },
      { source_id: "ghost", target_id: "helper", type: "Call", data: { call: "helper" } },
    ],
  };
}

function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

function shuffled<T>(array: T[], random: () => number): T[] {
  const copy = [...array];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function permute(graph: Graph, seed: number): Graph {
  const random = rng(seed);
  return {
    nodes: shuffled(graph.nodes, random).map((n) =>
      n.data?.children ? { ...n, data: { ...n.data, children: shuffled(n.data.children, random) } } : n,
    ),
    links: shuffled(graph.links, random),
  };
}

describe("loadGraph", () => {
  test("missing index", (t) => {
    assert.throws(() => loadGraph(join(tempDir(t), "none.json")), {
      message: "Index not found. Run the `index` tool first.",
    });
  });

  for (const [label, content] of [
    ["invalid JSON", "{oops"],
    ["null", "null"],
    ["array", "[]"],
    ["nodes not array", '{"nodes": {}, "links": []}'],
    ["links missing", '{"nodes": []}'],
  ]) {
    test(`malformed index: ${label}`, (t) => {
      const path = join(tempDir(t), "i.json");
      writeFileSync(path, content);
      assert.throws(() => loadGraph(path), { message: "Index file is malformed. Re-run the `index` tool." });
    });
  }

  test("valid index round-trips", (t) => {
    const path = join(tempDir(t), "i.json");
    writeFileSync(path, JSON.stringify(sampleGraph()));
    assert.deepEqual(loadGraph(path), sampleGraph());
  });
});

describe("listFileEntities", () => {
  test("direct children of the File node, sorted by position; unknown or nameless children dropped", () => {
    assert.deepEqual(listFileEntities(sampleGraph(), "a.py"), [
      { name: "os", type: "Import", start: 0, end: 0 },
      { name: "A", type: "Class", start: 1, end: 5 },
      { name: "B", type: "Class", start: 6, end: 9 },
      { name: "helper", type: "Function", start: 10, end: 11 },
    ]);
  });

  test("only File nodes match the path (a Folder with the same name does not)", () => {
    const g = sampleGraph();
    g.nodes = g.nodes.filter((n) => n.id !== "fa");
    assert.throws(
      () => listFileEntities(g, "a.py"),
      (e) => e instanceof NotFoundError,
    );
  });

  test("unknown file", () => {
    assert.throws(
      () => listFileEntities(sampleGraph(), "nope.py"),
      (e: unknown) => e instanceof NotFoundError && e.message === "File not found: nope.py",
    );
  });

  test("file without children or without data", () => {
    const g: Graph = {
      nodes: [
        { id: "f", name: "empty.py", type: "File", file_id: "f" },
        { id: "g", name: "nochildren.py", type: "File", file_id: "g", data: {} },
      ],
      links: [],
    };
    assert.deepEqual(listFileEntities(g, "empty.py"), []);
    assert.deepEqual(listFileEntities(g, "nochildren.py"), []);
  });

  test("entities without positions sort last and serialize without start/end", () => {
    const g: Graph = {
      nodes: [
        { id: "f", name: "x.py", type: "File", file_id: "f", data: { children: ["n1", "n2", "n3"] } },
        node("n1", "zeta", "Import", "f"),
        node("n2", "beta", "Function", "f", 4, 4),
        node("n3", "alpha", "Import", "f"),
      ],
      links: [],
    };
    const entities = listFileEntities(g, "x.py");
    assert.deepEqual(
      entities.map((e) => e.name),
      ["beta", "alpha", "zeta"],
    );
    assert.equal(JSON.stringify(entities[1]), '{"name":"alpha","type":"Import"}');
  });

  test("ties on position break by name, then type", () => {
    const g: Graph = {
      nodes: [
        { id: "f", name: "x.py", type: "File", file_id: "f", data: { children: ["1", "2", "3"] } },
        node("1", "b", "Function", "f", 1, 1),
        node("2", "a", "Function", "f", 1, 1),
        node("3", "a", "Class", "f", 1, 1),
      ],
      links: [],
    };
    assert.deepEqual(
      listFileEntities(g, "x.py").map((e) => `${e.name}:${e.type}`),
      ["a:Class", "a:Function", "b:Function"],
    );
  });

  test("output is identical for any order of nodes and children", () => {
    const expected = JSON.stringify(listFileEntities(sampleGraph(), "a.py"));
    for (let seed = 1; seed <= 50; seed++) {
      assert.equal(JSON.stringify(listFileEntities(permute(sampleGraph(), seed), "a.py")), expected, `seed ${seed}`);
    }
  });

  test("null entries in nodes are ignored", () => {
    const g = sampleGraph();
    (g.nodes as unknown[]).push(null);
    assert.equal(listFileEntities(g, "a.py").length, 4);
  });
});

describe("listEntityRelationships", () => {
  test("all entities with that name in the file, both directions, dangling links dropped, sorted", () => {
    assert.deepEqual(listEntityRelationships(sampleGraph(), "a.py", "run"), [
      {
        type: "Call",
        source: { name: "run", type: "Function", start: 2, end: 3, file: "a.py" },
        target: { name: "helper", type: "Function", start: 10, end: 11, file: "a.py" },
        data: { call: "helper" },
      },
      {
        type: "Call",
        source: { name: "run", type: "Function", start: 7, end: 8, file: "a.py" },
        target: { name: "run", type: "Function", start: 2, end: 3, file: "a.py" },
        data: { call: "run" },
      },
      {
        type: "Call",
        source: { name: "run", type: "Function", start: 7, end: 8, file: "a.py" },
        target: { name: "helper", type: "Function", start: 10, end: 11, file: "a.py" },
        data: { call: "helper" },
      },
      {
        type: "Call",
        source: { name: "main", type: "Function", start: 0, end: 2, file: "b.py" },
        target: { name: "run", type: "Function", start: 2, end: 3, file: "a.py" },
        data: { call: "run" },
      },
    ]);
  });

  test("entities with the same name in other files are not included", () => {
    const rels = listEntityRelationships(sampleGraph(), "b.py", "run");
    assert.deepEqual(
      rels.map((r) => `${r.source.name}@${r.source.file}->${r.target.name}@${r.target.file}`),
      ["main@b.py->run@b.py"],
    );
  });

  test("a link between two matching entities is reported once", () => {
    const rels = listEntityRelationships(sampleGraph(), "a.py", "run");
    assert.equal(rels.filter((r) => r.source.name === "run" && r.target.name === "run").length, 1);
  });

  test("relationship types sort alphabetically, then by source file and position", () => {
    const rels = listEntityRelationships(sampleGraph(), "a.py", "A");
    assert.deepEqual(rels, [
      {
        type: "Inheritance",
        source: { name: "B", type: "Class", start: 6, end: 9, file: "a.py" },
        target: { name: "A", type: "Class", start: 1, end: 5, file: "a.py" },
        data: { inheritance: "A" },
      },
    ]);
  });

  test("entity without relationships", () => {
    assert.deepEqual(listEntityRelationships(sampleGraph(), "a.py", "os"), []);
  });

  test("helper: incoming calls, dangling links in both directions dropped", () => {
    const rels = listEntityRelationships(sampleGraph(), "a.py", "helper");
    assert.deepEqual(
      rels.map((r) => `${r.type}:${r.source.start}->${r.target.name}`),
      ["Call:2->helper", "Call:7->helper"],
    );
  });

  test("unknown entity / unknown file", () => {
    assert.throws(
      () => listEntityRelationships(sampleGraph(), "a.py", "nope"),
      (e: unknown) => e instanceof NotFoundError && e.message === "Entity not found: nope in a.py",
    );
    assert.throws(
      () => listEntityRelationships(sampleGraph(), "nope.py", "run"),
      (e: unknown) => e instanceof NotFoundError && e.message === "File not found: nope.py",
    );
  });

  test("endpoint whose file is unknown serializes without file", () => {
    const g = sampleGraph();
    g.nodes.push({ id: "orphan", name: "orphan", type: "Function", data: { start: 1, end: 1 } });
    g.links.push({ source_id: "orphan", target_id: "helper", type: "Call" });
    const rel = listEntityRelationships(g, "a.py", "helper").find((r) => r.source.name === "orphan");
    assert.equal(JSON.stringify(rel?.source), '{"name":"orphan","type":"Function","start":1,"end":1}');
    assert.equal(rel?.data, undefined);
  });

  test("output is identical for any order of nodes, children and links", () => {
    for (const [file, name] of [
      ["a.py", "run"],
      ["a.py", "helper"],
      ["b.py", "main"],
    ]) {
      const expected = JSON.stringify(listEntityRelationships(sampleGraph(), file, name));
      for (let seed = 1; seed <= 50; seed++) {
        const actual = JSON.stringify(listEntityRelationships(permute(sampleGraph(), seed), file, name));
        assert.equal(actual, expected, `${file}:${name} seed ${seed}`);
      }
    }
  });

  test("null links are ignored", () => {
    const g = sampleGraph();
    (g.links as unknown[]).push(null);
    assert.equal(listEntityRelationships(g, "a.py", "helper").length, 2);
  });

  test("relationships with complex data sort deterministically by data", () => {
    const g: Graph = {
      nodes: [
        { id: "f", name: "x.py", type: "File", file_id: "f", data: { children: ["a", "b"] } },
        node("a", "a", "Function", "f", 0, 0),
        node("b", "b", "Function", "f", 1, 1),
      ],
      links: [
        { source_id: "a", target_id: "b", type: "Call", data: { call: "z" } },
        { source_id: "a", target_id: "b", type: "Call", data: { call: "m" } },
        { source_id: "a", target_id: "b", type: "Call" },
        { source_id: "a", target_id: "b", type: "Call", data: "plain" },
        { source_id: "a", target_id: "b", type: "Call", data: { call: "m" } },
      ],
    };
    const order = listEntityRelationships(g, "x.py", "a").map((r) => JSON.stringify(r.data));
    assert.deepEqual(order, ['"plain"', '{"call":"m"}', '{"call":"m"}', '{"call":"z"}', undefined]);
  });
});
