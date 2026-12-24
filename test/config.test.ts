import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { indexPathFor, repoHash } from "../src/access/index-access.ts";
import { UsageError } from "../src/contracts/errors.ts";
import { USAGE, expandHome, parseCli, resolveConfig, resolveStore } from "../src/utilities/config.ts";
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
    const c = resolveConfig("/repo/./a/../b", {}, HOME);
    assert.deepEqual(c, {
      directory: "/repo/b",
      repoId: "b",
      store: { kind: "ladybug", dir: "/home/tester/.codegraph/ladybug" },
      homeDir: "/home/tester/.codegraph",
      indexDir: "/home/tester/.codegraph/indexes",
      logDir: "/home/tester/.codegraph/logs",
      logLevel: "info",
    });
  });

  test("env overrides and ~ expansion", () => {
    const c = resolveConfig("~/code", { CODEGRAPH_HOME: "~/cg" }, HOME);
    assert.equal(c.directory, "/home/tester/code");
    assert.equal(c.homeDir, "/home/tester/cg");
    assert.equal(c.indexDir, "/home/tester/cg/indexes");
  });

  test("log settings: defaults, overrides, ~ expansion, base branch", () => {
    const d = resolveConfig("/r", { CODEGRAPH_HOME: "/cg" }, HOME);
    assert.equal(d.logDir, "/cg/logs");
    assert.equal(d.logLevel, "info");
    assert.equal("baseBranch" in d, false);
    const c = resolveConfig(
      "/r",
      { CODEGRAPH_LOG_DIR: "~/logs/./x", CODEGRAPH_LOG_LEVEL: "debug", CODEGRAPH_BASE_BRANCH: "develop" },
      HOME,
    );
    assert.equal(c.logDir, "/home/tester/logs/x");
    assert.equal(c.logLevel, "debug");
    assert.equal(c.baseBranch, "develop");
    assert.equal(resolveConfig("/r", { CODEGRAPH_LOG_LEVEL: "off" }, HOME).logLevel, "off");
    assert.equal("baseBranch" in resolveConfig("/r", { CODEGRAPH_BASE_BRANCH: "" }, HOME), false);
  });

  for (const bad of ["", "INFO", "trace", "verbose"]) {
    test(`rejects CODEGRAPH_LOG_LEVEL=${JSON.stringify(bad)}`, () => {
      assert.throws(() => resolveConfig("/r", { CODEGRAPH_LOG_LEVEL: bad }, HOME), UsageError);
    });
  }

  test("relative directory resolves against cwd", () => {
    assert.equal(resolveConfig("some/dir", {}, HOME).directory, join(process.cwd(), "some/dir"));
  });

  test("existing directory is canonicalized (symlinks resolved), so it maps to one index", (t) => {
    const base = tempDir(t);
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    const viaLink = resolveConfig(join(base, "link"), {}, HOME);
    const viaReal = resolveConfig(join(base, "real", "..", "real"), {}, HOME);
    assert.equal(viaLink.directory, join(base, "real"));
    assert.equal(indexPathFor(viaLink), indexPathFor(viaReal));
  });
});

describe("parseCli", () => {
  test("server mode", () => {
    const cli = parseCli(["/repo"], {}, HOME);
    assert.equal(cli.mode, "server");
    assert.equal(cli.config.directory, "/repo");
  });

  test("index-only with explicit output", () => {
    const cli = parseCli(["--index-only", "/repo", "~/out.json"], {}, HOME);
    assert.deepEqual([cli.mode, cli.mode === "index-only" && cli.output], ["index-only", "/home/tester/out.json"]);
  });

  test("index-only without output leaves it to the indexer", () => {
    const cli = parseCli(["--index-only", "/repo"], { CODEGRAPH_HOME: "/cg" }, HOME);
    assert.equal(cli.mode, "index-only");
    assert.equal("output" in cli, false);
  });

  for (const argv of [[], ["a", "b"], ["--index-only"], ["--index-only", "a", "b", "c"], ["--help"]]) {
    test(`usage error for ${JSON.stringify(argv)}`, () => {
      assert.throws(
        () => parseCli(argv, {}, HOME),
        (e: unknown) => e instanceof UsageError && e.message === USAGE,
      );
    });
  }

  test("usage text", () => {
    assert.equal(
      USAGE,
      "Usage: codegraph-mcp <directory>\n       codegraph-mcp --index-only <directory> [<output.json>]\n       codegraph-mcp --sync <directory>",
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

describe("indexer and graph store settings", () => {
  const home = "/home/tester";
  test("CODEGRAPH_INDEXER accepts only builtin", () => {
    assert.doesNotThrow(() => resolveConfig("/r", { CODEGRAPH_INDEXER: "builtin" }, home));
    assert.throws(
      () => resolveConfig("/r", { CODEGRAPH_INDEXER: "binary" }, home),
      (e: unknown) =>
        e instanceof UsageError && e.message === "The external binary indexer was removed: unset CODEGRAPH_INDEXER",
    );
    for (const bad of ["magic", ""]) {
      assert.throws(() => resolveConfig("/r", { CODEGRAPH_INDEXER: bad }, home), {
        message: `CODEGRAPH_INDEXER must be "builtin" or unset, got "${bad}"`,
      });
    }
  });

  test("variables of the removed binary indexer are ignored", () => {
    const env = {
      CODEGRAPH_BINARY: "/x",
      CODEGRAPH_BINARY_SHA256: "0",
      CODEGRAPH_SANDBOX: "0",
      CODEGRAPH_INDEX_TIMEOUT_MS: "soon",
    };
    assert.deepEqual(resolveConfig("/r", env, home), resolveConfig("/r", {}, home));
  });

  test("repo id", () => {
    assert.equal(resolveConfig("/r/app", { CODEGRAPH_REPO_ID: "custom" }, home).repoId, "custom");
    assert.equal(resolveConfig("/", {}, home).repoId, "root");
  });

  test("graph store selection", (t) => {
    const cgHome = "/nonexistent-cg-home";
    assert.deepEqual(resolveStore({}, cgHome), { kind: "ladybug", dir: "/nonexistent-cg-home/ladybug" }, "default");
    assert.equal(resolveStore({ CODEGRAPH_BACKEND: "none" }, cgHome), undefined);
    assert.deepEqual(resolveStore({ CODEGRAPH_BACKEND: "ladybug" }, cgHome), {
      kind: "ladybug",
      dir: "/nonexistent-cg-home/ladybug",
    });
    assert.deepEqual(resolveStore({ CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_LADYBUG_DIR: "~/graphs" }, cgHome, home), {
      kind: "ladybug",
      dir: "/home/tester/graphs",
    });
    assert.throws(() => resolveStore({ CODEGRAPH_BACKEND: "neo4j" }, cgHome), /CODEGRAPH_BACKEND must be one of/);
    assert.throws(() => resolveStore({ CODEGRAPH_BACKEND: "kuzu" }, cgHome), /CODEGRAPH_BACKEND must be one of/);
    const c = resolveConfig("/r", { CODEGRAPH_BACKEND: "ladybug", CODEGRAPH_HOME: tempDir(t) }, home);
    assert.equal(c.store?.kind, "ladybug");
  });

  test("--sync parsing", () => {
    assert.equal(parseCli(["--sync", "/r"], {}, home).mode, "sync");
    assert.throws(() => parseCli(["--sync"], {}, home), UsageError);
  });
});
