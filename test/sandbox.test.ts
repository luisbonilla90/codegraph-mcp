import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sandboxProfile, sbplString } from "../src/sandbox.ts";
import { tempDir } from "./helpers.ts";

test("sbplString quotes and escapes backslashes and double quotes", () => {
  assert.equal(sbplString("/a/b"), '"/a/b"');
  assert.equal(sbplString('/a"b'), '"/a\\"b"');
  assert.equal(sbplString("/a\\b"), '"/a\\\\b"');
  assert.equal(sbplString('\\"'), '"\\\\\\""');
});

test("profile denies network and all writes except the (canonical) index dir and /dev/null", (t) => {
  const dir = tempDir(t);
  const indexDir = join(dir, "indexes");
  mkdirSync(indexDir);
  assert.equal(
    sandboxProfile(indexDir),
    [
      "(version 1)",
      "(allow default)",
      "(deny network*)",
      "(deny file-write*)",
      `(allow file-write* (subpath ${sbplString(realpathSync(indexDir))}) (literal "/dev/null"))`,
    ].join("\n"),
  );
});

test("profile resolves symlinks in the writable dir (the kernel checks real paths)", (t) => {
  const dir = tempDir(t);
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link);
  assert.match(sandboxProfile(link), new RegExp(`subpath "${realpathSync(real).replace(/[/.]/g, "\\$&")}"`));
});

test("profile escapes hostile directory names", (t) => {
  const dir = join(tempDir(t), 'we"ird) (allow network*');
  mkdirSync(dir);
  const profile = sandboxProfile(dir);
  assert.ok(profile.includes(sbplString(realpathSync(dir))));
  assert.equal(profile.split("\n").length, 5);
});

test("profile requires the writable dir to exist", (t) => {
  assert.throws(() => sandboxProfile(join(tempDir(t), "missing")), { code: "ENOENT" });
});
