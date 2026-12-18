import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { verifyBinary } from "../src/binary.ts";
import { tempDir } from "./helpers.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function makeBinary(dir: string, content = "binary", mode = 0o755): string {
  const path = join(dir, "graph");
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

test("accepts a matching, non-writable regular file", (t) => {
  const path = makeBinary(tempDir(t));
  assert.doesNotThrow(() => verifyBinary(path, sha("binary")));
});

test("hash comparison is case-insensitive", (t) => {
  const path = makeBinary(tempDir(t));
  assert.doesNotThrow(() => verifyBinary(path, sha("binary").toUpperCase()));
});

test("missing binary points at the installer", (t) => {
  const path = join(tempDir(t), "nope");
  assert.throws(() => verifyBinary(path, sha("x")), {
    message: `graph binary not found at ${path}. Install it once with scripts/install-binary.sh (no runtime downloads).`,
  });
});

test("directory is rejected", (t) => {
  const path = join(tempDir(t), "dir");
  mkdirSync(path);
  assert.throws(() => verifyBinary(path, sha("x")), { message: `${path} is not a regular file` });
});

for (const mode of [0o775, 0o757, 0o777, 0o722]) {
  test(`group/world-writable mode ${mode.toString(8)} is rejected even if the hash matches`, (t) => {
    const path = makeBinary(tempDir(t), "binary", mode);
    assert.throws(() => verifyBinary(path, sha("binary")), {
      message: `${path} is group/world-writable; refusing to run (chmod 755 it).`,
    });
  });
}

test("hash mismatch is rejected with both hashes", (t) => {
  const path = makeBinary(tempDir(t), "tampered");
  const expected = sha("binary");
  assert.throws(() => verifyBinary(path, expected), {
    message: `graph binary SHA-256 mismatch. expected ${expected}, got ${sha("tampered")}. Refusing to run.`,
  });
});

test("a symlink to a valid binary is followed and verified", (t) => {
  const dir = tempDir(t);
  const real = makeBinary(dir);
  const link = join(dir, "link");
  symlinkSync(real, link);
  assert.doesNotThrow(() => verifyBinary(link, sha("binary")));
});
