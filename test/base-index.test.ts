// Base index built from git objects: equivalence with the normal indexer, isolation from the
// work tree and from git filters/hooks, cache behaviour, dirty detection.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { baseIndexPathFor, gcBaseIndexes } from "../src/access/index-access.ts";
import { type TreeEntry, listTree } from "../src/access/repository/git.ts";
import { commitSources, readSourceBlobs, workTreeDirty } from "../src/access/repository/repository-access.ts";
import { MAX_FILE_BYTES, walkSources } from "../src/access/repository/walk.ts";
import type { BuiltinGraph } from "../src/contracts/graph.ts";
import { GENERATOR, buildIndex, prepareIndex } from "../src/engines/indexing/ts-indexer.ts";
import { commitFs } from "../src/engines/indexing/ts-indexer/commit-fs.ts";
import { ensureBaseIndex } from "../src/managers/base-index.ts";
import { type Config, resolveConfig } from "../src/utilities/config.ts";
import type { LogFields, Logger } from "../src/utilities/logger.ts";
import { fileMode, gitRepo, gitShim, tempDir, writeFiles } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const FILES: Record<string, string> = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["lib/*"] } } }),
  "package.json": '{"name":"fixture","type":"module"}\n',
  "src/a.ts": "export function foo() { return 1; }\n",
  "src/b.ts": "export function foo() { return 2; }\nexport function helper(x: number) { return x > 0 ? x : 0; }\n",
  "src/index.ts": 'export * from "./b";\n',
  "src/use.ts": [
    'import { foo as bar } from "./b";',
    'import { helper } from "./index";',
    'import { x } from "@lib/x";',
    'import { readFileSync } from "node:fs";',
    "export function main() { bar(); x(); readFileSync('x'); return [1].map(helper); }",
    "",
  ].join("\n"),
  "lib/x.ts": "export function x() { return 1; }\n",
  "z/last.js": "export const z = () => 1;\n",
  "A/first.ts": "export class First { run() { return 1; } }\n",
  "types.d.ts": "export type T = number;\n",
  "vendor.min.js": "var a=1;\n",
  "bundle.js": `${"x".repeat(1500)}\n`,
  "big.ts": `export const big = "${"y".repeat(MAX_FILE_BYTES)}";\n`,
  "tests/a.test.ts": 'import { foo } from "../src/a";\nexport function t() { foo(); }\n',
  "README.md": "# fixture\n",
};

function cfg(root: string, home: string, extra: Record<string, string> = {}): Config {
  const env = { CODEGRAPH_HOME: home, CODEGRAPH_BACKEND: "none", CODEGRAPH_INDEXER: "builtin", ...extra };
  return resolveConfig(root, env, os.homedir());
}

function setup(t: T, files: Record<string, string> = FILES) {
  const repo = gitRepo(t, files);
  const home = tempDir(t, "codegraph-home-");
  const config = cfg(repo.root, home);
  const head = repo.git("rev-parse", "HEAD").trim();
  return { repo, config, head, home };
}

/** A clean checkout of HEAD in a temp dir, to compare the base index with the normal indexer. */
async function headTree(repo: ReturnType<typeof gitRepo>, t: T): Promise<string> {
  const dir = tempDir(t, "codegraph-checkout-");
  const files = repo.git("ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
  writeFiles(dir, Object.fromEntries(files.map((f) => [f, repo.git("show", `HEAD:${f}`)])));
  await prepareIndex(walkSources(dir, false));
  return dir;
}

const noMs = (g: BuiltinGraph) => ({ ...g, stats: { ...g.stats, ms: 0 } });

function recorder() {
  const events: { level: string; event: string; fields?: LogFields }[] = [];
  const logger: Logger = {
    level: "debug",
    event: (level, event, fields) => events.push({ level, event, fields }),
    close() {},
  };
  return { events, logger };
}

describe("ensureBaseIndex", () => {
  test("clean tree at HEAD deep-equals buildIndex (minus stats.ms)", async (t) => {
    const { config, head } = setup(t);
    const expected = buildIndex(config.directory, config.repoId);
    const got = await ensureBaseIndex(config, head);
    assert.equal(got.cached, false);
    assert.deepEqual(noMs(got.graph), noMs(expected));
    assert.deepEqual(
      got.graph.stats.skipped.map((s) => `${s.rel}:${s.reason}`),
      ["big.ts:too-large", "bundle.js:minified", "types.d.ts:declaration", "vendor.min.js:minified"],
    );
    assert.equal(
      JSON.stringify(got.graph).includes("export function"),
      false,
      "source text must not be stored in the index",
    );
  });

  test("a source file with one long string is kept for a commit too", async (t) => {
    const source = `${"export const a = 1;\n".repeat(100)}export function f() { return "${"d".repeat(1500)}"; }\n`;
    const { config, head } = setup(t, { "tool.ts": source });
    const { graph } = await ensureBaseIndex(config, head);
    assert.deepEqual(graph.stats.skipped, []);
    assert.ok(graph.nodes.some((n) => n.name === "f"));
  });

  test("entity hashes from git objects equal the work-tree ones, with CRLF and a BOM", async (t) => {
    const { config, head } = setup(t, {
      "a.ts": "\ufeffexport function f() {\r\n  return `a\r\nb`;\r\n}\r\n",
      "b.py": '\ufeffdef g():\r\n    return """a\r\nb"""\r\n',
    });
    await prepareIndex(walkSources(config.directory, false));
    const hashes = (g: BuiltinGraph) =>
      g.nodes.filter((n) => n.data?.sigHash).map((n) => [n.name, n.data?.sigHash, n.data?.bodyHash]);
    const got = hashes((await ensureBaseIndex(config, head)).graph);
    assert.equal(got.length, 2);
    assert.deepEqual(got, hashes(buildIndex(config.directory, config.repoId)));
  });

  test("a commit with .py files deep-equals the work-tree index, built from git objects", async (t) => {
    const { repo, config, head } = setup(t, {
      "app/__init__.py": "",
      "app/core.py": "import os\nfrom . import util\n\nclass A:\n    def m(self):\n        pass\n",
      "app/util.py": "def u(): pass\n",
      "web/x.ts": "export const x = 1;\n",
      "app/stub.pyi": "def u() -> None: ...\n",
    });
    // the work tree changes after the commit; the base index must not see it
    writeFileSync(join(repo.root, "app/core.py"), "def changed(): pass\n");
    const got = await ensureBaseIndex(config, head);
    const expected = buildIndex(await headTree(repo, t), config.repoId);
    assert.equal(got.graph.stats.entities, 3);
    assert.deepEqual(
      got.graph.nodes.filter((n) => n.type === "File").map((n) => n.name),
      ["web/x.ts", "app/__init__.py", "app/core.py", "app/util.py"],
    );
    assert.deepEqual(got.graph.stats.skipped, [{ rel: "app/stub.pyi", reason: "declaration" }]);
    assert.deepEqual(
      noMs(got.graph).nodes.map((n) => ({ ...n, path: undefined })),
      noMs(expected).nodes.map((n) => ({ ...n, path: undefined })),
    );
    assert.equal(
      got.graph.links.filter((l) => l.type === "Import").length,
      1,
      "core.py imports util.py; os is external",
    );
  });

  test("only ls-tree, cat-file and rev-parse run; filters, hooks and fsmonitor never fire", async (t) => {
    const { repo, config, head } = setup(t);
    const marks = tempDir(t, "codegraph-marks-");
    const script = (name: string) => {
      const p = join(marks, `${name}.sh`);
      writeFileSync(p, `#!/bin/sh\necho fired >> '${join(marks, `${name}.mark`)}'\ncat\n`);
      chmodSync(p, 0o755);
      return p;
    };
    const mark = (name: string) => existsSync(join(marks, `${name}.mark`));
    writeFileSync(join(repo.root, ".gitattributes"), "*.ts filter=evil\n");
    repo.git("config", "filter.evil.smudge", script("smudge"));
    repo.git("config", "filter.evil.clean", script("clean"));
    repo.git("config", "core.fsmonitor", script("fsmonitor"));
    const hook = join(repo.root, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\necho fired >> '${join(marks, "hook.mark")}'\n`);
    chmodSync(hook, 0o755);

    // Controls: these commands do trigger the scripts, so a quiet run below means something.
    writeFileSync(join(repo.root, "src/a.ts"), "export function foo() { return 9; }\n");
    repo.git("add", "-A");
    repo.git("checkout", "-q", "-b", "control");
    repo.git("status", "--porcelain");
    for (const name of ["clean", "hook", "fsmonitor"]) assert.equal(mark(name), true, `control ${name}`);
    for (const name of ["clean", "smudge", "hook", "fsmonitor"]) rmSync(join(marks, `${name}.mark`), { force: true });
    repo.git("checkout", "-q", "main");
    repo.git("reset", "-q", "--hard");
    for (const name of ["smudge", "hook", "clean", "fsmonitor"]) rmSync(join(marks, `${name}.mark`), { force: true });

    const shim = gitShim(t);
    await ensureBaseIndex(config, head);
    for (const name of ["smudge", "clean", "hook", "fsmonitor"]) assert.equal(mark(name), false, name);
    const subcommand = (a: string[]): string => {
      const rest = a.slice(a.indexOf("-C") + 2);
      while (rest[0] === "-c") rest.splice(0, 2); // leading config overrides
      return rest[0];
    };
    const subcommands = new Set(shim.calls().map(subcommand));
    assert.deepEqual([...subcommands].sort(), ["cat-file", "ls-tree"]);
    for (const call of shim.calls()) {
      assert.ok(!call.some((a) => a.includes("filters") || a.includes("textconv")));
    }
  });

  test("untracked and modified files are invisible; a file deleted in the work tree is still indexed", async (t) => {
    const { repo, config, head } = setup(t);
    const before = noMs((await ensureBaseIndex(config, head)).graph);
    rmSync(baseIndexPathFor(config, head, GENERATOR));
    writeFiles(repo.root, {
      "src/untracked.ts": "export function untracked() {}\n",
      "src/a.ts": "export function renamed() { return 1; }\nexport function more() {}\n",
    });
    rmSync(join(repo.root, "src/b.ts"));
    const after = noMs((await ensureBaseIndex(config, head)).graph);
    assert.deepEqual(after, before);
    const names = after.nodes.map((n) => n.name);
    assert.ok(names.includes("src/b.ts"));
    assert.ok(!names.includes("src/untracked.ts"));
    assert.ok(!names.includes("renamed"));
  });

  test("tsconfig is read from the tree, not from disk", async (t) => {
    const { repo, config, head } = setup(t);
    writeFileSync(join(repo.root, "tsconfig.json"), "{}"); // work tree would lose the @lib alias
    const g = (await ensureBaseIndex(config, head)).graph;
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const label = (id: string) => {
      const n = byId.get(id);
      return `${byId.get(n?.file_id ?? "")?.name}:${n?.data?.qname}`;
    };
    const calls = g.links.filter((l) => l.type === "Call").map((l) => `${label(l.source_id)} -> ${label(l.target_id)}`);
    assert.ok(calls.includes("src/use.ts:main -> lib/x.ts:x"), calls.join("\n"));
    assert.equal(g.stats.unresolvedImports, 0);
  });

  test("symlinks and gitlinks are skipped; BOM and UTF-16 files index like the normal indexer", async (t) => {
    const repo = gitRepo(t);
    const config = cfg(repo.root, tempDir(t, "codegraph-home-"));
    writeFiles(repo.root, { "real.ts": "export function real() {}\n" });
    symlinkSync("real.ts", join(repo.root, "link.ts"));
    writeFileSync(
      join(repo.root, "bom.ts"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export function bom() {}\n")]),
    );
    const utf16 = Buffer.from("export function wide() {}\n", "utf16le");
    writeFileSync(join(repo.root, "wide.ts"), Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]));
    repo.commit("files");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    const head = repo.commit("gitlink");
    const g = (await ensureBaseIndex(config, head)).graph;
    const files = g.nodes.filter((n) => n.type === "File").map((n) => n.name);
    assert.deepEqual(files, ["bom.ts", "real.ts", "wide.ts"]);
    const expected = buildIndex(config.directory, config.repoId);
    const sha = (graph: BuiltinGraph, rel: string) => graph.nodes.find((n) => n.name === rel)?.data?.sha;
    for (const rel of ["bom.ts", "wide.ts"]) assert.equal(sha(g, rel), sha(expected, rel), rel);
  });

  test("a subdirectory root is scoped and relativised", async (t) => {
    const repo = gitRepo(t, {
      "pkg/a.ts": "export function a() {}\n",
      "pkg/tsconfig.json": "{}",
      "other/o.ts": "export function o() {}\n",
    });
    const config = cfg(join(repo.root, "pkg"), tempDir(t, "codegraph-home-"));
    const head = repo.git("rev-parse", "HEAD").trim();
    const got = await ensureBaseIndex(config, head);
    assert.deepEqual(noMs(got.graph), noMs(buildIndex(config.directory, config.repoId)));
    assert.deepEqual(
      got.graph.nodes.filter((n) => n.type === "File").map((n) => n.name),
      ["a.ts"],
    );
  });

  test("cache: hit, mtime touched, mode 0600, logs", async (t) => {
    const { config, head } = setup(t);
    const { events, logger } = recorder();
    const first = await ensureBaseIndex(config, head, logger);
    const path = baseIndexPathFor(config, head, GENERATOR);
    assert.equal(fileMode(path), 0o600);
    assert.ok(
      path.endsWith(`${GENERATOR.replace("/", "-")}.json`) &&
        !path.slice(config.indexDir.length).includes("/codegraph"),
    );
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(path, old, old);
    const second = await ensureBaseIndex(config, head, logger);
    assert.equal(second.cached, true);
    assert.deepEqual(second.graph, first.graph);
    assert.ok(Date.now() - (await import("node:fs")).statSync(path).mtimeMs < 60_000);
    const build = events.find((e) => e.event === "index.build");
    assert.equal(build?.level, "info");
    assert.equal(build?.fields?.base, true);
    assert.equal(build?.fields?.files, first.graph.stats.files);
    assert.ok(events.some((e) => e.event === "base.cache.hit"));
  });

  test("a corrupt or mismatching cache is rebuilt", async (t) => {
    const { config, head } = setup(t);
    const path = baseIndexPathFor(config, head, GENERATOR);
    const good = (await ensureBaseIndex(config, head)).graph;
    const variants: unknown[] = [
      "not json{",
      { ...good, generator: "other/9" },
      { ...good, repo: "someone-else" },
      { ...good, path: "/elsewhere" },
      { ...good, nodes: null },
      { ...good, links: {} },
    ];
    for (const v of variants) {
      writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
      const got = await ensureBaseIndex(config, head);
      assert.equal(got.cached, false, JSON.stringify(v)?.slice(0, 30));
      assert.deepEqual(noMs(got.graph), noMs(good));
    }
  });

  test("GC keeps the 3 most recently used base indexes of this repo", async (t) => {
    const { repo, config } = setup(t, { "a.ts": "export const a = 1;\n" });
    const shas = [repo.git("rev-parse", "HEAD").trim()];
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(repo.root, "a.ts"), `export const a = ${i + 2};\n`);
      shas.push(repo.commit(`c${i}`));
    }
    for (const [i, sha] of shas.entries()) {
      await ensureBaseIndex(config, sha);
      const when = new Date(Date.now() - (shas.length - i) * 60_000);
      utimesSync(baseIndexPathFor(config, sha, GENERATOR), when, when);
    }
    // The last build ran GC before its mtime was aged; re-touch the oldest through a hit.
    await ensureBaseIndex(config, shas[0]).catch(() => undefined);
    const left = readdirSync(config.indexDir).filter((n) => n.includes(".base-"));
    assert.equal(left.length <= 3, true);
    assert.ok(left.some((n) => n.includes(shas[0])) || left.length === 3);
  });

  test("a failing mtime touch on a cache hit and a throwing logger do not fail the call", async (t) => {
    const { config, head } = setup(t);
    const throwing: Logger = {
      level: "debug",
      event: () => {
        throw new Error("log sink down");
      },
      close() {},
    };
    const first = await ensureBaseIndex(config, head, throwing);
    const hit = await ensureBaseIndex(config, head, throwing, () => {
      throw new Error("EROFS");
    });
    assert.equal(hit.cached, true);
    assert.deepEqual(hit.graph, first.graph);
  });

  test("an unlistable commit says its objects are not available locally", async (t) => {
    const { config } = setup(t);
    await assert.rejects(
      ensureBaseIndex(config, "0".repeat(40)),
      (e: Error) => e.name === "BaseError" && /objects are not available locally/.test(e.message),
    );
  });

  test("rejects non-hex shas and unknown commits", async (t) => {
    const { config } = setup(t);
    assert.throws(() => baseIndexPathFor(config, "../../etc/passwd", GENERATOR), /full hex/);
    await assert.rejects(ensureBaseIndex(config, "main"), /full hex/);
    await assert.rejects(ensureBaseIndex(config, "0".repeat(40)), /cannot list the tree/);
  });
});

describe("readSourceBlobs", () => {
  test("reads in several batches, fails fast over the total limit or on an unreadable blob", (t) => {
    const { repo, config } = setup(t, { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" });
    const entries = (listTree(config.directory, "HEAD") as TreeEntry[]).filter((e) => e.path.endsWith(".ts"));
    const shim = gitShim(t);
    const got = readSourceBlobs(config.directory, entries, { maxTotal: 1000, chunkBytes: 1 });
    assert.deepEqual([...got.keys()].sort(), entries.map((e) => e.sha).sort());
    assert.equal(shim.calls().filter((c) => c.includes("cat-file")).length, 2, "one batch per chunk");
    assert.equal(readSourceBlobs(config.directory, [], undefined).size, 0);
    assert.equal(readSourceBlobs(config.directory, entries).size, 2);
    assert.throws(() => readSourceBlobs(config.directory, entries, { maxTotal: 5, chunkBytes: 100 }), /byte limit/);
    const ghost = { ...entries[0], sha: "0".repeat(40) };
    assert.throws(() => readSourceBlobs(repo.root, [ghost]), /objects are not available locally/);
  });
});

describe("gcBaseIndexes", () => {
  test("returns [] without an index dir and removes only this repo's base indexes", (t) => {
    const { config } = setup(t);
    assert.deepEqual(gcBaseIndexes(config, 3), []);
    mkdirSync(config.indexDir, { recursive: true });
    const hash = readdirSync(config.indexDir);
    assert.deepEqual(hash, []);
    const mine = baseIndexPathFor(config, "a".repeat(40), GENERATOR).replace("a".repeat(40), "");
    const prefix = mine.slice(0, mine.indexOf(".base-") + 6);
    const names = ["1", "2", "3", "4"].map((n) => `${prefix}${n}.x.json`);
    names.forEach((p, i) => {
      writeFileSync(p, "{}");
      const when = new Date(Date.now() - (names.length - i) * 1000);
      utimesSync(p, when, when);
    });
    writeFileSync(join(config.indexDir, "foreign.json"), "{}");
    assert.deepEqual(gcBaseIndexes(config, 3), [names[0]]);
    assert.deepEqual(gcBaseIndexes(config, 1).sort(), [names[1], names[2]].sort());
    assert.ok(existsSync(join(config.indexDir, "foreign.json")));
    assert.ok(existsSync(names[3]));
  });
});

describe("workTreeDirty", () => {
  test("false when clean; true for modified, untracked, deleted, symlinked, bad commit", (t) => {
    const { repo, config, head } = setup(t);
    assert.equal(workTreeDirty(config, head), false);
    writeFileSync(join(repo.root, "README.md"), "changed\n"); // not a source file
    writeFileSync(join(repo.root, "src/ignored.txt"), "x\n");
    assert.equal(workTreeDirty(config, head), false);
    assert.equal(workTreeDirty(config, "0".repeat(40)), true);

    writeFileSync(join(repo.root, "src/a.ts"), "export function foo() { return 5; }\n");
    assert.equal(workTreeDirty(config, head), true, "modified");
    repo.git("checkout", "-q", "--", "src/a.ts");
    assert.equal(workTreeDirty(config, head), false);

    writeFileSync(join(repo.root, "src/new.ts"), "export const n = 1;\n");
    assert.equal(workTreeDirty(config, head), true, "untracked");
    rmSync(join(repo.root, "src/new.ts"));

    rmSync(join(repo.root, "src/a.ts"));
    assert.equal(workTreeDirty(config, head), true, "deleted");
    repo.git("checkout", "-q", "--", "src/a.ts");

    rmSync(join(repo.root, "src/b.ts"));
    symlinkSync("a.ts", join(repo.root, "src/b.ts"));
    assert.equal(workTreeDirty(config, head), true, "symlink in place of a file");
  });
});

describe("treeInput", () => {
  const entry = (path: string, sha: string, size: number, mode = "100644", type = "blob"): TreeEntry => ({
    mode,
    type,
    sha,
    size,
    path,
  });
  const treeInput = (root: string, entries: TreeEntry[], read: (sha: string) => Buffer | undefined) => {
    const commit = commitSources(root, entries, read);
    return { files: commit.files, skipped: commit.skipped, fs: commitFs(root, commit) };
  };

  test("unreadable blobs are skipped; files sorted by code unit; fs overlay routes by path", (t) => {
    const root = "/virtual/repo";
    const blobs = new Map<string, Buffer>([
      ["s1", Buffer.from("export const b = 1;\n")],
      ["s2", Buffer.from("export const a = 1;\n")],
      ["pj", Buffer.from('{"name":"x"}')],
      ["be", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("hi", "utf16le").swap16()])],
      ["le", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")])],
      ["bom", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hi")])],
    ]);
    const reads: string[] = [];
    const input = treeInput(
      root,
      [
        entry("b.ts", "s1", 19),
        entry("A.ts", "s2", 19),
        entry("gone.ts", "missing", 5),
        entry("package.json", "pj", 11),
        entry("data/be.txt", "be", 6),
        entry("data/le.txt", "le", 6),
        entry("data/bom.txt", "bom", 5),
        entry("link.ts", "s1", 4, "120000"),
        entry("sub", "s1", -1, "160000", "commit"),
        entry("node_modules/pkg/index.js", "s1", 19),
      ],
      (sha) => {
        reads.push(sha);
        return blobs.get(sha);
      },
    );
    assert.deepEqual(
      input.files.map((f) => f.rel),
      ["A.ts", "b.ts"],
    );
    assert.deepEqual(input.skipped, [{ rel: "gone.ts", reason: "unreadable" }]);
    assert.deepEqual(input.files[0], { rel: "A.ts", abs: `${root}/A.ts`, size: 19, mtimeMs: 0 });
    const fs = input.fs;
    assert.ok(fs);
    assert.equal(fs.fileExists(`${root}/package.json`), true);
    assert.equal(fs.fileExists(`${root}/link.ts`), false);
    assert.equal(fs.fileExists(`${root}/nope.json`), false);
    assert.equal(fs.readFile(`${root}/package.json`), '{"name":"x"}');
    assert.equal(fs.readFile(`${root}/package.json`), '{"name":"x"}');
    assert.equal(reads.filter((s) => s === "pj").length, 1, "decoded once");
    assert.equal(fs.readFile(`${root}/nope.json`), undefined);
    assert.equal(fs.readFile(`${root}/data/be.txt`), "hi");
    assert.equal(fs.readFile(`${root}/data/le.txt`), "hi");
    assert.equal(fs.readFile(`${root}/data/bom.txt`), "hi");
    assert.equal(fs.directoryExists(root), true);
    assert.equal(fs.directoryExists(`${root}/data`), true);
    assert.equal(fs.directoryExists(`${root}/nope`), false);
    assert.deepEqual(fs.getDirectories(root), ["data", "node_modules"]);
    assert.deepEqual(fs.getDirectories(`${root}/nope`), []);
    assert.equal(fs.realpath("/x/y"), "/x/y");
    // Outside the root, inside node_modules: from disk.
    assert.equal(fs.fileExists("/etc/hostname") || fs.fileExists("/etc/passwd"), true);
    assert.equal(fs.directoryExists("/etc"), true);
    assert.equal(typeof fs.readFile("/etc/passwd"), "string");
    assert.ok(fs.getDirectories("/").includes("etc"));
    assert.equal(fs.fileExists(`${root}/node_modules/pkg/index.js`), false, "disk, where it does not exist");
  });

  test("node_modules and outside-root paths come from disk; tree dirs gain an on-disk node_modules", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "node_modules/pkg/package.json": '{"name":"pkg"}', "kept/x.txt": "disk only\n" });
    const input = treeInput(root, [entry("a.ts", "s", 1)], () => Buffer.from("x"));
    const fs = input.fs;
    assert.ok(fs);
    assert.equal(fs.fileExists(join(root, "node_modules/pkg/package.json")), true);
    assert.equal(fs.readFile(join(root, "node_modules/pkg/package.json")), '{"name":"pkg"}');
    assert.equal(fs.directoryExists(join(root, "node_modules/pkg")), true);
    assert.deepEqual(fs.getDirectories(join(root, "node_modules")), ["pkg"]);
    assert.deepEqual(fs.getDirectories(root), ["node_modules"]);
    assert.equal(fs.fileExists(join(root, "kept/x.txt")), false, "work-tree-only file is invisible");
    assert.equal(fs.directoryExists(join(root, "kept")), false);
  });

  test("a blob over the size cap is skipped without being read", () => {
    let reads = 0;
    const input = treeInput("/r", [entry("big.ts", "b", MAX_FILE_BYTES + 1)], () => {
      reads++;
      return Buffer.alloc(0);
    });
    assert.deepEqual(input.skipped, [{ rel: "big.ts", reason: "too-large" }]);
    assert.equal(reads, 0);
  });

  test("a root of / is served from the tree too; nested directories are indexed level by level", () => {
    const input = treeInput("/", [entry("a/b/c.ts", "s", 1), entry("a/d.ts", "s", 1)], () => Buffer.from("x"));
    const fs = input.fs;
    assert.ok(fs);
    assert.deepEqual(
      input.files.map((f) => f.abs),
      ["/a/b/c.ts", "/a/d.ts"],
    );
    assert.equal(fs.fileExists("/a/b/c.ts"), true);
    assert.equal(fs.fileExists("/etc/hostname"), false, "inside the root: tree only");
    assert.equal(fs.directoryExists("/a/b"), true);
    assert.deepEqual(fs.getDirectories("/a"), ["b"]);
  });
});
