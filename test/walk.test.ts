import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { MAX_FILE_BYTES, MINIFIED_LINE_CHARS, gitListFiles, looksMinified, walkSources } from "../src/walk.ts";
import { tempDir, writeFiles } from "./helpers.ts";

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

  test("looksMinified", (t) => {
    const root = tempDir(t);
    writeFiles(root, { "a.js": "short\nlines\n", "b.js": "z".repeat(MINIFIED_LINE_CHARS + 5) });
    assert.equal(looksMinified(join(root, "a.js")), false);
    assert.equal(looksMinified(join(root, "b.js")), true);
    assert.equal(looksMinified(join(root, "missing.js")), false);
  });
});
