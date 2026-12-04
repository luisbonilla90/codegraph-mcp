// Neo4j backend: driver value conversion, the projection load (recording fake Db), git history
// and the sync lock. The shared store contract runs against a real Neo4j when credentials are
// available (env NEO4J_PASSWORD or ~/.codegraph/neo4j.env) and is skipped otherwise; it uses a
// unique repo id and deletes it afterwards.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import neo4j from "neo4j-driver";
import { resolveNeo4j } from "../src/config.ts";
import { gitHead, parseLog, readHistory } from "../src/git.ts";
import type { Graph } from "../src/graph.ts";
import { type Db, Neo4jStore, openDb, toPlain } from "../src/neo4j.ts";
import { type Row, buildProjection } from "../src/projection.ts";
import { withLock } from "../src/sync.ts";
import { tempDir, writeFiles } from "./helpers.ts";
import { storeContract } from "./store-contract.ts";

class FakeDb implements Db {
  writes: { query: string; params: Row }[] = [];
  autos: { query: string; params: Row }[] = [];
  reads: { query: string; params: Row }[] = [];
  answers: Row[][] = [];
  closed = 0;
  async write(query: string, params: Row = {}) {
    this.writes.push({ query, params });
  }
  async autoCommit(query: string, params: Row = {}) {
    this.autos.push({ query, params });
  }
  async read(query: string, params: Row = {}): Promise<Row[]> {
    this.reads.push({ query, params });
    return this.answers.shift() ?? [];
  }
  async close() {
    this.closed++;
  }
}

describe("Neo4j driver values", () => {
  test("toPlain converts driver values", () => {
    assert.deepEqual(toPlain({ a: [1, null, "x"], b: undefined }), { a: [1, null, "x"], b: null });
    const node = new neo4j.types.Node(neo4j.int(1), ["CodeNode"], { name: "f", n: neo4j.int(7) }, "e1");
    const node2 = new neo4j.types.Node(neo4j.int(2), ["CodeNode"], { name: "g" }, "e2");
    const rel = new neo4j.types.Relationship(
      neo4j.int(3),
      neo4j.int(1),
      neo4j.int(2),
      "CALLS",
      { count: 1 },
      "r",
      "e1",
      "e2",
    );
    assert.deepEqual(toPlain(node), { labels: ["CodeNode"], properties: { name: "f", n: 7 } });
    assert.deepEqual(toPlain(rel), { type: "CALLS", properties: { count: 1 } });
    const path = new neo4j.types.Path(node, node2, [new neo4j.types.PathSegment(node, rel, node2)]);
    assert.deepEqual(toPlain(path), [
      {
        start: { labels: ["CodeNode"], properties: { name: "f", n: 7 } },
        relationship: { type: "CALLS", properties: { count: 1 } },
        end: { labels: ["CodeNode"], properties: { name: "g" } },
      },
    ]);
    assert.equal(toPlain(new neo4j.types.Date(2026, 11, 30)), "2026-11-30");
  });
});

describe("Neo4jStore (fake db)", () => {
  test("replaceRepo wipes the repo, creates nodes by label and relationships by type, then the repo node", async () => {
    const graph: Graph & { path: string } = {
      path: "/r",
      nodes: [
        { id: "root", name: "", type: "Folder", data: { children: ["f1"] } },
        { id: "f1", name: "a.ts", type: "File", parent_id: "root", data: { children: ["e1"] } },
        { id: "e1", name: "foo", type: "Function", parent_id: "f1", file_id: "f1", data: { qname: "foo" } },
      ],
      links: [{ source_id: "e1", target_id: "e1", type: "Call", data: { count: 2 } }],
    };
    const db = new FakeDb();
    const store = new Neo4jStore(db);
    await store.replaceRepo(buildProjection(graph, "r1"));
    assert.match(db.autos[0].query, /DETACH DELETE n\} IN TRANSACTIONS|DETACH DELETE n \} IN TRANSACTIONS/);
    assert.deepEqual(db.autos[0].params, { repo: "r1" });
    const fileWrite = db.writes.find((w) => w.query.includes(":`File`"));
    assert.equal((fileWrite?.params.rows as Row[])[0].id, "f1");
    const calls = db.writes.find((w) => w.query.includes("`CALLS`"))?.params.rows as Row[];
    assert.deepEqual(calls, [{ s: "e1", t: "e1", p: { count: 2 } }]);
    const repoWrite = db.writes[db.writes.length - 1];
    assert.deepEqual(repoWrite.params.roots, ["root"]);
    assert.equal(repoWrite.params.head, null);
    await store.close();
    assert.equal(db.closed, 1);
  });

  test("reads map rows and pass the repo; LIMIT is an integer literal", async () => {
    const db = new FakeDb();
    const store = new Neo4jStore(db);
    db.answers.push([{ path: "/src/r" }]);
    assert.equal(await store.loadedFrom("r"), "/src/r");
    assert.equal(await store.loadedFrom("r"), null);
    db.answers.push([{ commits: 3, churn: 7 }]);
    assert.deepEqual(await store.fileHistory("r", ["a.ts"]), { commits: 3, churn: 7 });
    assert.deepEqual(await store.fileHistory("r", ["a.ts"]), { commits: 0, churn: 0 });
    db.answers.push([{ file: "b.ts", coChanges: 2 }]);
    assert.deepEqual(await store.coChanges("r", ["a.ts"], 7.9), [{ file: "b.ts", coChanges: 2 }]);
    assert.match(db.reads.at(-1)?.query ?? "", /LIMIT 7$/);
    db.answers.push([{ file: "t.ts", isTest: null }]);
    assert.deepEqual(await store.importersOf("r", ["a.ts"], 10), [{ file: "t.ts", isTest: false }]);
    await store.neighbors("r", ["a"], "out", 5);
    assert.match(
      db.reads.at(-1)?.query ?? "",
      /\(t:CodeNode\)-\[r:CALLS\|REFERENCES\|EXTENDS\|IMPLEMENTS\]->\(n:CodeNode\)/,
    );
    assert.equal(store.dialect, "neo4j");
    await assert.rejects(store.rawQuery("r", "LOAD CSV FROM 'x' AS l RETURN l", {}, {}), /LOAD/);
    await store.rawQuery("r", "RETURN $repo AS r", { repo: "spoofed", x: 1 }, { maxRows: 3 });
    assert.deepEqual(db.reads.at(-1)?.params, { repo: "r", x: 1 });
  });
});

describe("git history parsing", () => {
  test("commits, churn, authors, last change and co-changes", () => {
    const log = [
      "@@h1\t100\talice@x",
      "",
      "1\t2\ta.ts",
      "3\t0\tb.ts",
      "-\t-\timg.png",
      "@@h2\t200\tbob@x",
      "",
      "5\t5\ta.ts",
      "1\t1\tb.ts",
      "@@h3\t300\talice@x",
      "",
      "1\t0\ta.ts",
      "@@h4\t400\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
      "@@h5\t500\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
      "@@h6\t600\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
    ].join("\n");
    const { files, coChanges } = parseLog(log, (p) => p.endsWith(".ts"));
    assert.deepEqual(files.get("a.ts"), { commits: 3, churn: 14, authors: 2, lastChange: 300 });
    assert.deepEqual(files.get("b.ts"), { commits: 2, churn: 5, authors: 2, lastChange: 200 });
    assert.equal(files.has("img.png"), false);
    assert.deepEqual(coChanges, [
      { a: "c.ts", b: "d.ts", count: 3 },
      { a: "a.ts", b: "b.ts", count: 2 },
    ]);
  });

  test("binary files count as zero churn, odd headers and ties sort deterministically", () => {
    const log = ["@@h1", "-\t-\timg.png", "1\t1\ta.ts", "1\t1\tb.ts", "1\t1\tc.ts"];
    log.push("@@h2\tnotanumber", "1\t1\ta.ts", "1\t1\tb.ts", "1\t1\tc.ts", "junk line");
    const { files, coChanges } = parseLog(log.join("\n"), () => true);
    assert.deepEqual(files.get("img.png"), { commits: 1, churn: 0, authors: 1, lastChange: 0 });
    assert.deepEqual(files.get("a.ts")?.lastChange, 0);
    assert.deepEqual(
      coChanges.map((c) => `${c.a}+${c.b}`),
      ["a.ts+b.ts", "a.ts+c.ts", "b.ts+c.ts"],
    );
  });

  test("equal co-change counts are ordered by path whatever the log order", () => {
    const pairs = [
      ["c.ts", "d.ts"],
      ["a.ts", "c.ts"],
      ["a.ts", "b.ts"],
      ["b.ts", "d.ts"],
      ["a.ts", "d.ts"],
    ];
    for (const order of [pairs, [...pairs].reverse()]) {
      const lines: string[] = [];
      for (const [x, y] of order) for (const h of ["h1", "h2"]) lines.push(`@@${h}\t1\ta`, `1\t1\t${x}`, `1\t1\t${y}`);
      assert.deepEqual(
        parseLog(lines.join("\n"), () => true).coChanges.map((c) => `${c.a}+${c.b}`),
        ["a.ts+b.ts", "a.ts+c.ts", "a.ts+d.ts", "b.ts+d.ts", "c.ts+d.ts"],
      );
    }
  });

  test("huge commits are ignored for coupling", () => {
    const lines = ["@@h\t1\ta"];
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    lines.push("@@h2\t2\ta");
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    assert.deepEqual(parseLog(lines.join("\n"), () => true).coChanges, []);
  });
});

describe("git history from a real repository", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      stdio: "ignore",
    });

  test("readHistory reports per-file history and co-changes; undefined outside git", async (t) => {
    const root = tempDir(t);
    if (await gitHead(root)) return t.skip("tmpdir is inside a git work tree");
    assert.equal(await readHistory(root, () => true), undefined);
    git(root, "init", "-q");
    writeFiles(root, { "a.ts": "1\n", "b.ts": "1\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    writeFiles(root, { "a.ts": "1\n2\n", "b.ts": "1\n2\n" });
    git(root, "commit", "-qam", "two");
    const h = await readHistory(root, (p) => p.endsWith(".ts"));
    assert.equal(h?.head, await gitHead(root));
    assert.deepEqual(h?.files.get("a.ts")?.commits, 2);
    assert.deepEqual(h?.coChanges, [{ a: "a.ts", b: "b.ts", count: 2 }]);
  });

  test("works without PATH in the parent env; a broken log still yields the head", async (t) => {
    const root = tempDir(t);
    if (await gitHead(root)) return t.skip("tmpdir is inside a git work tree");
    git(root, "init", "-q");
    writeFiles(root, { "a.ts": "1\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    const savedPath = process.env.PATH;
    Reflect.deleteProperty(process.env, "PATH");
    let head: string | undefined;
    try {
      head = await gitHead(root);
    } finally {
      process.env.PATH = savedPath;
    }
    assert.match(head ?? "", /^[0-9a-f]{40}$/);
    // Corrupt the commit object: rev-parse HEAD still answers, git log fails.
    const objects = join(root, ".git", "objects", (head as string).slice(0, 2));
    const obj = join(objects, (head as string).slice(2));
    chmodSync(objects, 0o700);
    chmodSync(obj, 0o600);
    writeFileSync(obj, "garbage");
    const h = await readHistory(root, () => true);
    assert.equal(h?.head, head);
    assert.equal(h?.files.size, 0);
    assert.deepEqual(h?.coChanges, []);
  });
});

describe("withLock", () => {
  test("serializes holders and breaks stale locks of dead processes", async (t) => {
    const dir = tempDir(t);
    const lock = join(dir, "x.lock");
    const order: string[] = [];
    await Promise.all([
      withLock(lock, async () => {
        order.push("a1");
        await new Promise((r) => setTimeout(r, 50));
        order.push("a2");
      }),
      withLock(lock, async () => {
        order.push("b1");
      }),
    ]);
    assert.ok(order.join() === "a1,a2,b1" || order.join() === "b1,a1,a2");
    writeFiles(dir, { "x.lock": "999999999" });
    assert.equal(await withLock(lock, async () => "ok"), "ok");
  });

  test("times out when the lock is held by a live process", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    writeFiles(join(lock, ".."), { "x.lock": String(process.ppid) });
    await assert.rejects(
      withLock(lock, async () => 1, 300),
      /timed out waiting for index lock/,
    );
  });
});

// ------------------------------------------------------------------ integration

const neo4jConfig = (() => {
  try {
    return resolveNeo4j(process.env, join(os.homedir(), ".codegraph"));
  } catch {
    return undefined;
  }
})();

const dbOf = (g: unknown) => (g as Neo4jStore).db;

storeContract({
  name: "Neo4j",
  skip: neo4jConfig ? false : "Neo4j not configured (NEO4J_PASSWORD or ~/.codegraph/neo4j.env)",
  storeConfig: () => ({ kind: "neo4j", neo4j: neo4jConfig as NonNullable<typeof neo4jConfig> }),
  filesQuery: "MATCH (f:CodeNode:File {repo: $repo}) RETURN f.file AS file ORDER BY file LIMIT 2",
  dropRepo: async (g, repo) => {
    await dbOf(g).autoCommit("MATCH (r:CodeRepo {id: $repo}) DETACH DELETE r", { repo });
  },
  cleanup: async (g, repo) => {
    await dbOf(g).autoCommit("MATCH (n:CodeNode {repo: $repo}) DETACH DELETE n", { repo });
    await dbOf(g).autoCommit("MATCH (r:CodeRepo {id: $repo}) DETACH DELETE r", { repo });
  },
});

describe("openDb", { skip: neo4jConfig ? false : "Neo4j not configured" }, () => {
  test("read sessions reject writes", async () => {
    const db = openDb(neo4jConfig as NonNullable<typeof neo4jConfig>);
    try {
      await assert.rejects(db.read("CREATE (x:CgEvil) RETURN x"), /read access mode|not allowed/i);
      assert.deepEqual(await db.read("RETURN 1 AS one"), [{ one: 1 }]);
    } finally {
      await db.close();
    }
  });
});
