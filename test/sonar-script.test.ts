import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

const SCRIPT = resolve("scripts/sonar.mjs");

describe("npm run sonarQube without Docker", { skip: process.platform === "win32" }, () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cg-sonar-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = () => spawnSync(process.execPath, [SCRIPT], { cwd: dir, env: { PATH: dir }, encoding: "utf-8" });
  const fakeDocker = (script: string) => {
    writeFileSync(join(dir, "docker"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, "docker"), 0o755);
  };

  const cases: [string, string | undefined, RegExp][] = [
    ["not installed", undefined, /WARNING: .*not installed/],
    ["no compose plugin", '[ "$1" != compose ]', /WARNING: .*Compose plugin/],
    ["daemon down", '[ "$1" != info ]', /WARNING: .*daemon is not running/],
  ];
  for (const [name, script, warning] of cases) {
    test(`${name}: warns, exits 0 and does nothing else`, () => {
      if (script) fakeDocker(script);
      const { status, stderr, stdout } = run();
      assert.equal(status, 0);
      assert.match(stderr, warning);
      assert.equal(stdout, "");
      assert.equal(existsSync(join(dir, ".sonar")), false);
    });
  }
});
