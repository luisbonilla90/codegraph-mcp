import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  MAX_FILE_BYTES,
  MINIFIED_LINE_CHARS,
  classifyPath,
  gitListFiles,
  looksMinified,
  looksMinifiedBuffer,
  walkSources,
} from "../src/access/repository/walk.ts";
import { tempDir, writeFiles } from "./helpers.ts";

/** A normal source file with one long string: long lines hold less than half of its bytes. */
const LONG_STRING_SOURCE = [
  ...Array.from({ length: 100 }, (_, i) => `export const v${i} = ${i};`),
  `export const description = "${"d".repeat(1500)}";`,
  "",
].join("\n");

const FILES: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.jsx": "export const B = () => null;\n",
  "src/c.d.ts": "declare const c: number;\n",
  "src/bundle.min.js": "x\n",
  "src/long.js": `${"x".repeat(MINIFIED_LINE_CHARS + 1)}\n`,
  "src/big.ts": `// ${"y".repeat(10)}\n`.repeat(Math.ceil(MAX_FILE_BYTES / 13) + 10),
  "dist/out.js": "built\n",
  "node_modules/p/index.js": "dep\n",
  ".cache/x.ts": "hidden\n",
  "notes.md": "text\n",
  "ignored/gen.ts": "export const g = 1;\n",
};

describe("walkSources", () => {
  test("filesystem walk: sources only, with skip reasons", (t) => {
    const root = tempDir(t);
    writeFiles(root, FILES);
    const r = walkSources(root, false);
    assert.equal(r.source, "fs");
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["ignored/gen.ts", "src/a.ts", "src/b.jsx"],
    );
    assert.deepEqual(r.skipped, [
      { rel: "src/big.ts", reason: "too-large" },
      { rel: "src/bundle.min.js", reason: "minified" },
      { rel: "src/c.d.ts", reason: "declaration" },
      { rel: "src/long.js", reason: "minified" },
    ]);
  });

  test("inside git: .gitignore'd files are skipped, untracked ones kept", (t) => {
    const root = tempDir(t);
    writeFiles(root, { ...FILES, ".gitignore": "ignored/\n" });
    execFileSync("git", ["init", "-q", root]);
    const r = walkSources(root);
    assert.equal(r.source, "git");
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["src/a.ts", "src/b.jsx"],
    );
    assert.ok(gitListFiles(root)?.includes("src/a.ts"));
  });

  test("outside git, gitListFiles is undefined", (t) => {
    const root = tempDir(t);
    // A temp dir is not a work tree unless os.tmpdir() itself is inside one.
    if (gitListFiles(root) !== undefined) return t.skip("tmpdir is inside a git work tree");
    assert.equal(walkSources(root).source, "fs");
  });

  test("python: .py indexed, .pyi is a declaration, *.egg-info and venv directories excluded", (t) => {
    const root = tempDir(t);
    writeFiles(root, {
      "pkg/a.py": "x = 1\n",
      "pkg/a.pyi": "x: int\n",
      "pkg.egg-info/gen.py": "x = 1\n",
      "venv/lib/b.py": "x = 1\n",
      ".venv/c.py": "x = 1\n",
    });
    const r = walkSources(root, false);
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["pkg/a.py"],
    );
    assert.deepEqual(r.skipped, [{ rel: "pkg/a.pyi", reason: "declaration" }]);
    assert.equal(classifyPath("pkg/a.pyi"), "declaration");
    assert.equal(classifyPath("pkg.egg-info/gen.py"), "excluded-dir");
  });

  test("symlinks: inside followed once, outside and cycles skipped", (t) => {
    const base = tempDir(t);
    const root = join(base, "repo");
    writeFiles(root, { "src/a.ts": "export const a = 1;\n" });
    writeFiles(base, { "outside/secret.ts": "export const s = 1;\n" });
    symlinkSync(join(root, "src/a.ts"), join(root, "alias.ts"));
    symlinkSync(join(base, "outside"), join(root, "out"));
    mkdirSync(join(root, "loop"));
    symlinkSync(join(root, "loop"), join(root, "loop", "again"));
    const r = walkSources(root, false);
    // Reached twice (directly and via alias.ts): indexed once, under its direct path.
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["src/a.ts"],
    );
  });

  test("FIFOs and other special files are skipped", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a.ts": "export {};\n" });
    execFileSync("mkfifo", [join(root, "pipe.ts")]);
    assert.deepEqual(
      walkSources(root, false).files.map((f) => f.rel),
      ["a.ts"],
    );
  });

  test("symlinks to the root itself or to its parent are not followed", (t) => {
    const base = tempDir(t);
    const root = join(base, "repo");
    writeFiles(root, { "a.ts": "export const a = 1;\n" });
    writeFiles(base, { "sibling.ts": "export const s = 1;\n" });
    symlinkSync(root, join(root, "self"));
    symlinkSync(base, join(root, "up"));
    symlinkSync(join(root, "gone"), join(root, "broken.ts"));
    assert.deepEqual(
      walkSources(root, false).files.map((f) => f.rel),
      ["a.ts"],
    );
  });

  test("a file reached only through several directory aliases is indexed once, deterministically", (t) => {
    const base = tempDir(t);
    const root = join(base, "repo");
    writeFiles(root, { "src/a.ts": "export const a = 1;\n", "src/z.ts": "export const z = 1;\n" });
    for (const n of ["l3", "l1", "l5", "l2", "l4", "l0"]) symlinkSync(join(root, "src"), join(root, n));
    const r = walkSources(root, false);
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["src/a.ts", "src/z.ts"],
    );
  });

  test("results and skips are sorted regardless of discovery order", (t) => {
    const root = tempDir(t);
    const files: Record<string, string> = {};
    for (const n of ["m", "c", "x", "a", "q", "e"]) {
      files[`${n}.ts`] = "export {};\n";
      files[`${n}.min.js`] = "x\n";
    }
    writeFiles(root, files);
    const r = walkSources(root, false);
    const rels = r.files.map((f) => f.rel);
    assert.deepEqual(rels, [...rels].sort());
    const skipped = r.skipped.map((f) => f.rel);
    assert.equal(skipped.length, 6);
    assert.deepEqual(skipped, [...skipped].sort());
  });

  test("an unreadable directory is skipped, not fatal", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a.ts": "export {};\n", "locked/b.ts": "export {};\n" });
    if (process.getuid?.() === 0) return t.skip("root bypasses directory permissions");
    chmodSync(join(root, "locked"), 0o000);
    try {
      assert.deepEqual(
        walkSources(root, false).files.map((f) => f.rel),
        ["a.ts"],
      );
    } finally {
      chmodSync(join(root, "locked"), 0o700);
    }
  });

  test("git mode: symlinks pointing outside or to dangling targets are skipped; works without PATH", (t) => {
    const base = tempDir(t);
    const root = join(base, "repo");
    writeFiles(root, { "a.ts": "export {};\n", "dir/b.ts": "export {};\n" });
    writeFiles(base, { "outside.ts": "export {};\n" });
    symlinkSync(join(base, "outside.ts"), join(root, "ext.ts"));
    symlinkSync(join(root, "gone.ts"), join(root, "dangling.ts"));
    symlinkSync(join(root, "dir"), join(root, "dirlink.ts"));
    symlinkSync(join(root, "a.ts"), join(root, "alias.ts"));
    execFileSync("git", ["init", "-q", root]);
    const saved = process.env.PATH;
    Reflect.deleteProperty(process.env, "PATH");
    let r: ReturnType<typeof walkSources>;
    try {
      r = walkSources(root);
    } finally {
      process.env.PATH = saved;
    }
    assert.equal(r.source, "git");
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["a.ts", "dir/b.ts"],
    );
  });

  test("dot directories are excluded at any depth, dot files are kept", (t) => {
    const root = tempDir(t);
    writeFiles(root, {
      "src/.eslintrc.js": "module.exports = {};\n",
      "src/.cache/x.ts": "export {};\n",
      "src/deep/.git/hook.js": "x\n",
      "src/deep/ok.ts": "export {};\n",
    });
    assert.deepEqual(
      walkSources(root, false).files.map((f) => f.rel),
      ["src/.eslintrc.js", "src/deep/ok.ts"],
    );
  });

  for (const useGit of [false, true]) {
    test(`symlinks into dot directories or to files outside the repo are skipped (git: ${useGit})`, (t) => {
      const base = tempDir(t);
      const root = join(base, "repo");
      writeFiles(root, { ".hidden/x.ts": "export {};\n", "a.ts": "export {};\n", "real/b.ts": "export {};\n" });
      writeFiles(base, { "secret.ts": "export {};\n" });
      symlinkSync(join(base, "secret.ts"), join(root, "secret.ts"));
      symlinkSync(".hidden/x.ts", join(root, "file-link.ts"));
      symlinkSync(".hidden", join(root, "visible-dir"));
      symlinkSync("real", join(root, ".dotlink"));
      if (useGit) execFileSync("git", ["init", "-q", root]);
      assert.deepEqual(
        walkSources(root, useGit).files.map((f) => f.rel),
        ["a.ts", "real/b.ts"],
      );
    });
  }

  test("a dot-named symlink to a file is kept, like a dot file", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "source.txt": "export const a = 1;\n" });
    symlinkSync("source.txt", join(root, ".alias.ts"));
    assert.deepEqual(
      walkSources(root, false).files.map((f) => f.rel),
      [".alias.ts"],
    );
  });

  test("self-referencing links and mutual directory cycles terminate", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a/b/c.ts": "export {};\n", "x/y.ts": "export {};\n" });
    symlinkSync("loop.ts", join(root, "loop.ts"));
    symlinkSync("../..", join(root, "a/b/root"));
    symlinkSync("../x", join(root, "a/to-x"));
    symlinkSync("../a", join(root, "x/to-a"));
    assert.deepEqual(
      walkSources(root, false).files.map((f) => f.rel),
      ["a/b/c.ts", "x/y.ts"],
    );
  });

  test("works when the repo root itself is reached through a symlink", (t) => {
    const base = tempDir(t);
    writeFiles(base, { "real/a.ts": "export {};\n", "real/sub/b.ts": "export {};\n" });
    symlinkSync(join(base, "real"), join(base, "linked"));
    assert.deepEqual(
      walkSources(join(base, "linked"), false).files.map((f) => f.rel),
      ["a.ts", "sub/b.ts"],
    );
  });

  test("one long string among normal lines is indexed, a bundle with a licence header is not", (t) => {
    const root = tempDir(t);
    writeFiles(root, {
      "tool.ts": LONG_STRING_SOURCE,
      "bundle.js": `/*! licence */\n// header\n${"var a=1;".repeat(1000)}\n`,
    });
    const r = walkSources(root, false);
    assert.deepEqual(
      r.files.map((f) => f.rel),
      ["tool.ts"],
    );
    assert.deepEqual(r.skipped, [{ rel: "bundle.js", reason: "minified" }]);
  });

  test("looksMinified", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a.js": "short\nlines\n", "b.js": "z".repeat(MINIFIED_LINE_CHARS + 5) });
    assert.equal(looksMinified(join(root, "a.js")), false);
    assert.equal(looksMinified(join(root, "b.js")), true);
    assert.equal(looksMinified(join(root, "missing.js")), false);
  });

  test("looksMinifiedBuffer", () => {
    assert.equal(looksMinifiedBuffer(Buffer.from("short\nlines\n")), false);
    assert.equal(looksMinifiedBuffer(Buffer.from("z".repeat(MINIFIED_LINE_CHARS + 1))), true);
    assert.equal(
      looksMinifiedBuffer(Buffer.from(`${"z".repeat(MINIFIED_LINE_CHARS)}\n${"z".repeat(MINIFIED_LINE_CHARS)}`)),
      false,
    );
  });

  test("looksMinifiedBuffer: minified only when long lines hold more than half of the bytes", () => {
    const long = "z".repeat(MINIFIED_LINE_CHARS + 1);
    // the two newlines and the short line add up to as many bytes as the long line
    const half = `${long}\n${"a".repeat(long.length - 2)}\n`;
    assert.equal(Buffer.byteLength(half), long.length * 2);
    assert.equal(looksMinifiedBuffer(Buffer.from(half)), false);
    assert.equal(looksMinifiedBuffer(Buffer.from(half.slice(0, -1))), true);
    // several long lines add up, and the last one counts without a newline
    assert.equal(looksMinifiedBuffer(Buffer.from(`${"a\n".repeat(600)}${long}\n${long}`)), true);
    assert.equal(looksMinifiedBuffer(Buffer.from(`${"a\n".repeat(600)}${long}`)), false);
  });

  test("looksMinifiedBuffer: an empty buffer is not minified", () => {
    assert.equal(looksMinifiedBuffer(Buffer.alloc(0)), false);
  });

  test("classifyPath", () => {
    assert.equal(classifyPath("src/a.ts"), "ok");
    assert.equal(classifyPath("A.TSX"), "ok");
    assert.equal(classifyPath("notes.md"), "not-source");
    assert.equal(classifyPath("node_modules/p/index.js"), "excluded-dir");
    assert.equal(classifyPath(".cache/x.ts"), "excluded-dir");
    assert.equal(classifyPath("dist/out.js"), "excluded-dir");
    assert.equal(classifyPath("src/c.d.ts"), "declaration");
    assert.equal(classifyPath("src/c.d.mts"), "declaration");
    assert.equal(classifyPath("src/bundle.min.js"), "minified");
    assert.equal(classifyPath("dist.ts"), "ok");
  });
});
