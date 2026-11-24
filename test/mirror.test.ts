import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { repoHash } from "../src/config.ts";
import { buildFilteredView, mirrorWithoutDotDirectories } from "../src/mirror.ts";
import { fileMode, listTree, tempDir, writeFiles, writeSampleRepo } from "./helpers.ts";

function mirror(t: Parameters<typeof tempDir>[0], setup: (src: string) => void): { src: string; dest: string } {
  const base = tempDir(t);
  const src = join(base, "repo");
  const dest = join(base, "view");
  mkdirSync(src);
  mkdirSync(dest);
  setup(src);
  mirrorWithoutDotDirectories(src, dest);
  return { src, dest };
}

describe("mirrorWithoutDotDirectories", () => {
  test("drops dot directories at any depth, keeps dot files", (t) => {
    const { dest } = mirror(t, (src) => {
      writeSampleRepo(src);
      writeFiles(src, { "src/.cache/x.py": "x", "src/deep/.git/config": "x", "src/deep/ok.py": "x" });
    });
    assert.deepEqual(listTree(dest), [
      ".env",
      "README.md",
      "lib.rs",
      "src/",
      "src/app.py",
      "src/deep/",
      "src/deep/ok.py",
      "src/util.js",
    ]);
  });

  test("files are hard links to the originals (no copies, same content)", (t) => {
    const { src, dest } = mirror(t, (s) => writeFiles(s, { "a.py": "content" }));
    assert.equal(statSync(join(dest, "a.py")).ino, statSync(join(src, "a.py")).ino);
    assert.equal(readFileSync(join(dest, "a.py"), "utf-8"), "content");
  });

  test("empty directories are mirrored", (t) => {
    const { dest } = mirror(t, (s) => mkdirSync(join(s, "empty")));
    assert.deepEqual(listTree(dest), ["empty/"]);
  });

  test("symlinked file inside the repo is mirrored as its target", (t) => {
    const { src, dest } = mirror(t, (s) => {
      writeFiles(s, { "real/a.py": "a" });
      symlinkSync("real/a.py", join(s, "alias.py"));
    });
    assert.deepEqual(listTree(dest), ["alias.py", "real/", "real/a.py"]);
    assert.equal(statSync(join(dest, "alias.py")).ino, statSync(join(src, "real/a.py")).ino);
  });

  test("symlinked directory inside the repo is mirrored as a real directory", (t) => {
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "pkg/a.py": "a" });
      symlinkSync("pkg", join(s, "pkg-link"));
    });
    assert.deepEqual(listTree(dest), ["pkg-link/", "pkg-link/a.py", "pkg/", "pkg/a.py"]);
  });

  test("symlinks pointing outside the repo are skipped (files and directories)", (t) => {
    const outside = tempDir(t);
    writeFiles(outside, { "secret.py": "s", "dir/inner.py": "i" });
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "a.py": "a" });
      symlinkSync(join(outside, "secret.py"), join(s, "secret.py"));
      symlinkSync(join(outside, "dir"), join(s, "dir"));
      symlinkSync("..", join(s, "parent"));
    });
    assert.deepEqual(listTree(dest), ["a.py"]);
  });

  test("symlinks into dot directories, and dot-named directory links, are skipped", (t) => {
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { ".git/config": "c", ".hidden/x.py": "x", "a.py": "a" });
      symlinkSync(".git/config", join(s, "config-link"));
      symlinkSync(".hidden", join(s, "visible-dir"));
      mkdirSync(join(s, "real"));
      symlinkSync("real", join(s, ".dotlink"));
    });
    assert.deepEqual(listTree(dest), ["a.py", "real/"]);
  });

  test("dot-named symlink to a file is kept, like a dot file", (t) => {
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "a.py": "a" });
      symlinkSync("a.py", join(s, ".alias"));
    });
    assert.deepEqual(listTree(dest), [".alias", "a.py"]);
  });

  test("broken and self-referencing symlinks are skipped", (t) => {
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "a.py": "a" });
      symlinkSync("missing.py", join(s, "broken"));
      symlinkSync("loop", join(s, "loop"));
    });
    assert.deepEqual(listTree(dest), ["a.py"]);
  });

  test("symlink cycles terminate (link to root, to ancestor, mutual links)", (t) => {
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "a/b/c.py": "c", "x/y.py": "y" });
      symlinkSync("..", join(s, "a/up")); // a/up -> root
      symlinkSync("../..", join(s, "a/b/root")); // -> root
      symlinkSync(".", join(s, "self")); // -> root
      symlinkSync("../x", join(s, "a/to-x"));
      symlinkSync("../a", join(s, "x/to-a")); // a -> x -> a cycle
    });
    const tree = listTree(dest);
    assert.ok(tree.includes("a/b/c.py"));
    assert.ok(tree.includes("a/to-x/y.py"));
    assert.ok(tree.includes("x/to-a/b/c.py"));
    assert.ok(!tree.some((p) => p.startsWith("self") || p.startsWith("a/up") || p.startsWith("a/b/root")));
    assert.ok(!tree.includes("a/to-x/to-a/"), "cycle a -> x -> a must stop");
    assert.ok(!tree.includes("x/to-a/to-x/"), "cycle x -> a -> x must stop");
  });

  test("sockets and FIFOs are skipped", (t) => {
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "a.py": "a" });
      execFileSync("mkfifo", [join(s, "pipe")]);
    });
    assert.deepEqual(listTree(dest), ["a.py"]);
  });

  test("unreadable subdirectories are skipped instead of failing", { skip: process.getuid?.() === 0 }, (t) => {
    let locked = "";
    t.after(() => locked && chmodSync(locked, 0o755));
    const { dest } = mirror(t, (s) => {
      writeFiles(s, { "a.py": "a", "locked/b.py": "b" });
      locked = join(s, "locked");
      chmodSync(locked, 0o000);
    });
    assert.deepEqual(listTree(dest), ["a.py", "locked/"]);
  });

  test("works when the repo root itself is reached through a symlink", (t) => {
    const base = tempDir(t);
    writeFiles(base, { "real/a.py": "a", "real/sub/b.py": "b" });
    symlinkSync(join(base, "real"), join(base, "linked"));
    symlinkSync("../sub", join(base, "real/sub/self"));
    const dest = join(base, "view");
    mkdirSync(dest);
    mirrorWithoutDotDirectories(join(base, "linked"), dest);
    assert.deepEqual(listTree(dest), ["a.py", "sub/", "sub/b.py"]);
  });

  test("source files are never modified", (t) => {
    const base = tempDir(t);
    const src = join(base, "repo");
    writeSampleRepo(src);
    const before = listTree(src);
    const dest = join(base, "view");
    mkdirSync(dest);
    mirrorWithoutDotDirectories(src, dest);
    writeFileSync(join(base, "unrelated"), "x");
    assert.deepEqual(listTree(src), before);
  });
});

describe("buildFilteredView", () => {
  test("creates a private 0700 view named after the repo hash, under viewsDir", (t) => {
    const base = tempDir(t);
    const src = join(base, "repo");
    writeSampleRepo(src);
    const viewsDir = join(base, "home", "views");
    const view = buildFilteredView(src, viewsDir);
    assert.equal(view, realpathSync(view), "returned path is canonical");
    assert.ok(view.startsWith(`${realpathSync(viewsDir)}/${repoHash(src)}-`));
    assert.equal(fileMode(view), 0o700);
    assert.equal(fileMode(viewsDir), 0o700);
    assert.ok(listTree(view).includes("src/app.py"));
  });

  test("every call gets its own view (concurrent runs cannot clobber each other)", (t) => {
    const base = tempDir(t);
    const src = join(base, "repo");
    writeSampleRepo(src);
    const viewsDir = join(base, "views");
    const views = Array.from({ length: 5 }, () => buildFilteredView(src, viewsDir));
    assert.equal(new Set(views).size, 5);
    for (const v of views) assert.ok(existsSync(join(v, "src/app.py")));
    assert.equal(readdirSync(viewsDir).length, 5);
  });

  test("removes the partial view when mirroring fails", (t) => {
    const base = tempDir(t);
    const viewsDir = join(base, "views");
    assert.throws(() => buildFilteredView(join(base, "missing"), viewsDir), { code: "ENOENT" });
    assert.deepEqual(readdirSync(viewsDir), []);
  });
});
