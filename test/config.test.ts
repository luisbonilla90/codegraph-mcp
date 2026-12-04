import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  DEFAULT_INDEX_TIMEOUT_MS,
  PINNED_BINARY_SHA256,
  USAGE,
  UsageError,
  expandHome,
  indexPathFor,
  parseCli,
  readEnvFile,
  repoHash,
  resolveConfig,
  resolveNeo4j,
  resolveStore,
} from "../src/config.ts";
import { tempDir, writeFiles } from "./helpers.ts";

const HOME = "/home/tester";

describe("expandHome", () => {
  test("expands ~ and ~/", () => {
    assert.equal(expandHome("~", HOME), HOME);
    assert.equal(expandHome("~/x/y", HOME), "/home/tester/x/y");
  });
  test("leaves other paths untouched", () => {
    assert.equal(expandHome("/abs/~/x", HOME), "/abs/~/x");
    assert.equal(expandHome("~other/x", HOME), "~other/x");
    assert.equal(expandHome("rel", HOME), "rel");
  });
});

describe("resolveConfig", () => {
  test("defaults", () => {
    const c = resolveConfig("/repo/./a/../b", {}, "darwin", HOME);
    assert.deepEqual(c, {
      directory: "/repo/b",
      repoId: "b",
      indexer: "builtin",
      store: undefined,
      homeDir: "/home/tester/.codegraph",
      binaryPath: "/home/tester/.codegraph/bin/graph",
      expectedSha256: PINNED_BINARY_SHA256,
      indexDir: "/home/tester/.codegraph/indexes",
      viewsDir: "/home/tester/.codegraph/views",
      useSandbox: true,
      timeoutMs: DEFAULT_INDEX_TIMEOUT_MS,
    });
    assert.equal(DEFAULT_INDEX_TIMEOUT_MS, 600_000);
  });

  test("env overrides, ~ expansion and lowercase hash", () => {
    const c = resolveConfig(
      "~/code",
      {
        CODEGRAPH_HOME: "~/cg",
        CODEGRAPH_BINARY: "~/bin/graph2",
        CODEGRAPH_BINARY_SHA256: "ABCDEF",
        CODEGRAPH_SANDBOX: "0",
        CODEGRAPH_INDEX_TIMEOUT_MS: "1500",
      },
      "darwin",
      HOME,
    );
    assert.equal(c.directory, "/home/tester/code");
    assert.equal(c.homeDir, "/home/tester/cg");
    assert.equal(c.binaryPath, "/home/tester/bin/graph2");
    assert.equal(c.expectedSha256, "abcdef");
    assert.equal(c.indexDir, "/home/tester/cg/indexes");
    assert.equal(c.viewsDir, "/home/tester/cg/views");
    assert.equal(c.useSandbox, false);
    assert.equal(c.timeoutMs, 1500);
  });

  test("relative directory resolves against cwd", () => {
    assert.equal(resolveConfig("some/dir", {}, "darwin", HOME).directory, join(process.cwd(), "some/dir"));
  });

  test("existing directory is canonicalized (symlinks resolved), so it maps to one index", (t) => {
    const base = tempDir(t);
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    const viaLink = resolveConfig(join(base, "link"), {}, "darwin", HOME);
    const viaReal = resolveConfig(join(base, "real", "..", "real"), {}, "darwin", HOME);
    assert.equal(viaLink.directory, join(base, "real"));
    assert.equal(indexPathFor(viaLink), indexPathFor(viaReal));
  });

  test("binary defaults to <CODEGRAPH_HOME>/bin/graph", () => {
    assert.equal(resolveConfig("/r", { CODEGRAPH_HOME: "/cg" }, "linux", HOME).binaryPath, "/cg/bin/graph");
  });

  test("sandbox only on darwin, and only disabled by exactly '0'", () => {
    assert.equal(resolveConfig("/r", {}, "linux", HOME).useSandbox, false);
    assert.equal(resolveConfig("/r", { CODEGRAPH_SANDBOX: "0" }, "darwin", HOME).useSandbox, false);
    assert.equal(resolveConfig("/r", { CODEGRAPH_SANDBOX: "false" }, "darwin", HOME).useSandbox, true);
    assert.equal(resolveConfig("/r", { CODEGRAPH_SANDBOX: "1" }, "darwin", HOME).useSandbox, true);
  });

  for (const bad of ["0", "-1", "1.5", "abc", "", "10ms"]) {
    test(`rejects CODEGRAPH_INDEX_TIMEOUT_MS=${JSON.stringify(bad)}`, () => {
      assert.throws(() => resolveConfig("/r", { CODEGRAPH_INDEX_TIMEOUT_MS: bad }, "darwin", HOME), UsageError);
    });
  }
});

describe("parseCli", () => {
  test("server mode", () => {
    const cli = parseCli(["/repo"], {}, "darwin", HOME);
    assert.equal(cli.mode, "server");
    assert.equal(cli.config.directory, "/repo");
  });

  test("index-only with explicit output", () => {
    const cli = parseCli(["--index-only", "/repo", "~/out.json"], {}, "darwin", HOME);
    assert.deepEqual([cli.mode, cli.mode === "index-only" && cli.output], ["index-only", "/home/tester/out.json"]);
  });

  test("index-only without output writes to the server's index path", () => {
    const cli = parseCli(["--index-only", "/repo"], { CODEGRAPH_HOME: "/cg" }, "darwin", HOME);
    assert.equal(cli.mode, "index-only");
    assert.equal(cli.mode === "index-only" && cli.output, indexPathFor(cli.config));
  });

  for (const argv of [[], ["a", "b"], ["--index-only"], ["--index-only", "a", "b", "c"], ["--help"]]) {
    test(`usage error for ${JSON.stringify(argv)}`, () => {
      assert.throws(
        () => parseCli(argv, {}, "darwin", HOME),
        (e: unknown) => e instanceof UsageError && e.message === USAGE,
      );
    });
  }

  test("usage text", () => {
    assert.equal(
      USAGE,
      "Usage: mcp-server-codegraph <directory>\n       mcp-server-codegraph --index-only <directory> [<output.json>]\n       mcp-server-codegraph --sync <directory>",
    );
  });
});

describe("index path", () => {
  test("is <indexDir>/<first 32 hex of sha256(directory)>.json", () => {
    const expected = createHash("sha256").update("/repo").digest("hex").slice(0, 32);
    assert.equal(repoHash("/repo"), expected);
    assert.equal(indexPathFor({ directory: "/repo", indexDir: "/cg/indexes" }), `/cg/indexes/${expected}.json`);
  });

  test("is stable and distinct per repo (pins compatibility with existing indexes)", () => {
    assert.equal(repoHash("/repo"), "816fc349d3faebf805d1bed70fce7e14");
    assert.notEqual(repoHash("/repo"), repoHash("/repo2"));
  });
});

describe("Neo4j and indexer settings", () => {
  const home = "/home/tester";
  test("no password: Neo4j disabled", () => {
    assert.equal(resolveNeo4j({}, "/nonexistent-cg-home"), undefined);
  });

  test("env values and defaults", () => {
    assert.deepEqual(resolveNeo4j({ NEO4J_PASSWORD: "pw" }, "/nonexistent-cg-home"), {
      uri: "bolt://127.0.0.1:7707",
      user: "neo4j",
      password: "pw",
      database: "neo4j",
    });
  });

  test("$CODEGRAPH_HOME/neo4j.env is read; env wins", (t) => {
    const dir = tempDir(t);
    writeFiles(dir, {
      "neo4j.env": "# comment\n\nNEO4J_PASSWORD='from-file'\nNEO4J_USER=u\nNEO4J_URI=neo4j://localhost:1\nnot-a-pair\n",
    });
    assert.deepEqual(readEnvFile(join(dir, "neo4j.env")), {
      NEO4J_PASSWORD: "from-file",
      NEO4J_USER: "u",
      NEO4J_URI: "neo4j://localhost:1",
    });
    const c = resolveNeo4j({ NEO4J_DATABASE: "db2" }, dir);
    assert.deepEqual(c, { uri: "neo4j://localhost:1", user: "u", password: "from-file", database: "db2" });
    assert.equal(resolveNeo4j({ NEO4J_PASSWORD: "env" }, dir)?.password, "env");
  });

  test("non-loopback hosts are refused unless allowed; bad URIs are usage errors", () => {
    assert.throws(
      () => resolveNeo4j({ NEO4J_PASSWORD: "p", NEO4J_URI: "bolt://db.example.com:7687" }, "/x"),
      /not loopback/,
    );
    assert.equal(
      resolveNeo4j(
        { NEO4J_PASSWORD: "p", NEO4J_URI: "bolt://db.example.com:7687", CODEGRAPH_NEO4J_ALLOW_REMOTE: "1" },
        "/x",
      )?.uri,
      "bolt://db.example.com:7687",
    );
    assert.throws(() => resolveNeo4j({ NEO4J_PASSWORD: "p", NEO4J_URI: "::nope" }, "/x"), UsageError);
  });

  test("indexer selection and repo id", () => {
    assert.equal(resolveConfig("/r/app", { CODEGRAPH_INDEXER: "binary" }, "linux", home).indexer, "binary");
    assert.throws(
      () => resolveConfig("/r", { CODEGRAPH_INDEXER: "magic" }, "linux", home),
      /CODEGRAPH_INDEXER must be/,
    );
    assert.equal(resolveConfig("/r/app", { CODEGRAPH_REPO_ID: "custom" }, "linux", home).repoId, "custom");
    assert.equal(resolveConfig("/", {}, "linux", home).repoId, "root");
  });

  test("graph store selection", (t) => {
    const cgHome = "/nonexistent-cg-home";
    assert.equal(resolveStore({}, cgHome), undefined, "no backend, no password: JSON only");
    assert.deepEqual(resolveStore({ NEO4J_PASSWORD: "pw" }, cgHome), {
      kind: "neo4j",
      neo4j: { uri: "bolt://127.0.0.1:7707", user: "neo4j", password: "pw", database: "neo4j" },
    });
    assert.equal(resolveStore({ NEO4J_PASSWORD: "pw", CODEGRAPH_BACKEND: "none" }, cgHome), undefined);
    assert.deepEqual(resolveStore({ CODEGRAPH_BACKEND: "ladybug" }, cgHome), {
      kind: "ladybug",
      dir: "/nonexistent-cg-home/ladybug",
    });
    assert.deepEqual(resolveStore({ CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LADYBUG_DIR: "~/graphs" }, cgHome, home), {
      kind: "ladybug",
      dir: "/home/tester/graphs",
    });
    assert.throws(() => resolveStore({ CODEGRAPH_BACKEND: "neo4j" }, cgHome), /needs NEO4J_PASSWORD/);
    assert.throws(() => resolveStore({ CODEGRAPH_BACKEND: "kuzu" }, cgHome), /CODEGRAPH_BACKEND must be one of/);
    const c = resolveConfig("/r", { CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_HOME: tempDir(t) }, "linux", home);
    assert.equal(c.store?.kind, "ladybug");
  });

  test("--sync parsing", () => {
    assert.equal(parseCli(["--sync", "/r"], {}, "linux", home).mode, "sync");
    assert.throws(() => parseCli(["--sync"], {}, "linux", home), UsageError);
  });
});
