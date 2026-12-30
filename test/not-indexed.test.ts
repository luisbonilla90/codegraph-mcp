// Why a path is not in the graph: the reasons of "Not indexed", and that nothing is revealed about paths
// outside the root.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { MAX_FILE_BYTES, whyNotIndexed } from "../src/access/repository/walk.ts";
import { type ServerDeps, callTool } from "../src/clients/server.ts";
import { resetFreshness } from "../src/managers/sync.ts";
import { NOOP_LOGGER } from "../src/utilities/logger.ts";
import { configFor, gitRepo, tempDir, writeFiles } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const MINIFIED = `${"var a=1;".repeat(500)}\n`;
const FILES: Record<string, string> = {
  "src/app.js": "function run() {}\n",
  "src/types.d.ts": "export declare const a: number;\n",
  "src/bundle.js": MINIFIED,
  "src/lib.min.js": "var a=1;\n",
  "src/big.js": `${"// x\n".repeat(MAX_FILE_BYTES / 5 + 1)}`,
  "src/main.rs": "fn main() {}\n",
  "node_modules/dep/index.js": "module.exports = 1;\n",
  "gen/out.js": "function generated() {}\n",
  ".gitignore": "gen/\n",
};

/** path -> reason, for every reason. */
const REASONS: [string, string][] = [
  ["node_modules/dep/index.js", "excluded directory"],
  ["node_modules", "excluded directory"],
  ["src/types.d.ts", "declaration file"],
  ["src/bundle.js", "minified"],
  ["src/lib.min.js", "minified"],
  ["src/big.js", "too large"],
  ["src/main.rs", "language not supported"],
  ["gen/out.js", "ignored by git"],
  ["src", "directory"],
];

/** A git repo with one file of each kind, plus links, and a folder next to it that must stay unknown. */
function setup(t: T) {
  const repo = gitRepo(t, FILES);
  const outside = tempDir(t, "codegraph-outside-");
  writeFiles(outside, { "secret.rs": "x\n", "secret.js": "function s() {}\n" });
  symlinkSync(join(outside, "secret.rs"), join(repo.root, "src/leak.rs"));
  symlinkSync(outside, join(repo.root, "src/away"));
  symlinkSync(join(repo.root, "src/app.js"), join(repo.root, "src/alias.js"));
  symlinkSync(join(repo.root, "node_modules/dep/index.js"), join(repo.root, "src/dep.js"));
  execFileSync("mkfifo", [join(repo.root, "src/pipe.js")]);
  return { repo, outside };
}

describe("whyNotIndexed", () => {
  test("names the walk rule that leaves a path out", (t) => {
    const { repo } = setup(t);
    for (const [path, reason] of REASONS) assert.equal(whyNotIndexed(repo.root, path), reason, path);
    assert.equal(whyNotIndexed(repo.root, "./src/main.rs"), "language not supported");
    assert.equal(whyNotIndexed(repo.root, join(repo.root, "src/main.rs")), "language not supported");
    assert.equal(whyNotIndexed(repo.root, "src/dep.js"), "excluded directory", "a link into an excluded directory");
  });

  test("gives no reason for an indexable file, a missing one or a special file", (t) => {
    const { repo } = setup(t);
    for (const path of ["src/app.js", "src/alias.js", "src/nope.js", "node_modules/nope.js", "src/pipe.js"]) {
      assert.equal(whyNotIndexed(repo.root, path), undefined, path);
    }
  });

  test("gives no reason outside the root, lexically or after resolving links", (t) => {
    const { repo, outside } = setup(t);
    const up = `../${outside.split("/").pop()}`;
    for (const path of [
      `${up}/secret.rs`,
      `src/../${up}/secret.rs`,
      `${up}/nope.rs`,
      "..",
      "",
      ".",
      "/etc/hostname",
      join(outside, "secret.js"),
      "src/leak.rs",
      "src/away",
      "src/away/secret.js",
      "src/main.rs\0",
    ]) {
      assert.equal(whyNotIndexed(repo.root, path), undefined, JSON.stringify(path));
    }
  });

  test("outside git nothing is ignored by git", (t) => {
    const root = tempDir(t);
    writeFiles(root, { ".gitignore": "gen/\n", "gen/out.js": "1\n" });
    assert.equal(whyNotIndexed(root, "gen/out.js"), undefined);
  });
});

describe("a tool given a path that is not indexed", () => {
  async function connect(t: T) {
    const { repo, outside } = setup(t);
    const config = configFor(repo.root, tempDir(t, "codegraph-home-"), { CODEGRAPH_BACKEND: "ladybug" });
    const deps: ServerDeps = { store: (c) => openStore(c), logger: NOOP_LOGGER };
    t.after(() => closeStores());
    resetFreshness();
    const call = async (name: string, args: unknown) => (await callTool(config, name, args, deps)).content[0].text;
    return { call, outside };
  }

  test("every tool that takes a path says why", async (t) => {
    const { call } = await connect(t);
    const path = "src/main.rs";
    const expected = "Not indexed: src/main.rs (language not supported)";
    for (const [name, args] of [
      ["list_file_entities", { path }],
      ["list_entity_relationships", { path, name: "main" }],
      ["impact", { path }],
      ["impact", { path, name: "main" }],
      ["dependencies", { path }],
      ["tests_for", { path }],
      ["estimate_change", { targets: [{ path: "src/app.js" }, { path, name: "main" }] }],
    ] as const) {
      assert.equal(await call(name, args), expected, `${name} ${JSON.stringify(args)}`);
    }
    for (const [file, reason] of REASONS) {
      assert.equal(await call("list_file_entities", { path: file }), `Not indexed: ${file} (${reason})`);
    }
  });

  test("an indexed file or a path outside the root answers as before", async (t) => {
    const { call, outside } = await connect(t);
    const secret = join(outside, "secret.rs");
    for (const path of [secret, "src/leak.rs", "src/nope.js"]) {
      assert.equal(await call("list_file_entities", { path }), `File not found: ${path}`);
      assert.equal(await call("impact", { path }), `File not found: ${path}`);
      assert.equal(await call("impact", { path, name: "x" }), `Entity not found: x in ${path}`);
    }
    assert.equal(await call("impact", { path: "src/app.js", name: "nope" }), "Entity not found: nope in src/app.js");
    assert.equal(
      await call("list_entity_relationships", { path: "src/app.js", name: "nope" }),
      "Entity not found: nope in src/app.js",
    );
  });
});
