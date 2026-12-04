import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { type Config, resolveConfig } from "../src/config.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FAKE_SOURCE = join(ROOT, "test", "fixtures", "fake-graph.mjs");
export const IS_DARWIN = process.platform === "darwin";

/** Canonical temp directory (macOS: /private/var/...), removed when the test finishes. */
export function tempDir(t: Pick<TestContext, "after">, prefix = "codegraph-test-"): string {
  const dir = realpathSync(mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type Behavior = {
  mode?: "normal" | "fail" | "garbage" | "badshape" | "nooutput";
  delayMs?: number;
  shuffleSeed?: number;
  dangling?: boolean;
  probe?: { writePath: string; port: number };
};

export type FakeBinary = { binaryPath: string; sha256: string; setBehavior: (b: Behavior) => void };

/** Installs the fake `graph` binary at <homeDir>/bin/graph (mode 0755) with a behavior file. */
export function installFakeBinary(homeDir: string, behavior: Behavior = {}): FakeBinary {
  const binDir = join(homeDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const binaryPath = join(binDir, "graph");
  // Node force-propagates NODE_V8_COVERAGE to every child process (even with an explicit
  // env), so under `npm run test:coverage` the fake would try to write coverage files and
  // the sandbox would rightly deny it. Drop the variable before node starts.
  const content = `#!/usr/bin/env -S -u NODE_V8_COVERAGE ${process.execPath}\n${readFileSync(FAKE_SOURCE, "utf-8")}`;
  writeFileSync(binaryPath, content);
  chmodSync(binaryPath, 0o755);
  const setBehavior = (b: Behavior) => writeFileSync(`${binaryPath}.behavior.json`, JSON.stringify(b));
  setBehavior(behavior);
  return { binaryPath, sha256: createHash("sha256").update(content).digest("hex"), setBehavior };
}

export function envFor(homeDir: string, fake: FakeBinary, extra: Record<string, string> = {}): Record<string, string> {
  return {
    CODEGRAPH_HOME: homeDir,
    CODEGRAPH_BINARY: fake.binaryPath,
    CODEGRAPH_BINARY_SHA256: fake.sha256,
    CODEGRAPH_INDEXER: "binary",
    CODEGRAPH_BACKEND: "none", // JSON-tool tests; graph-store tests pass CODEGRAPH_BACKEND=ladybug
    ...extra,
  };
}

export function configFor(
  directory: string,
  homeDir: string,
  fake: FakeBinary,
  extra: Record<string, string> = {},
): Config {
  return resolveConfig(directory, envFor(homeDir, fake, extra), process.platform, os.homedir());
}

/** A small polyglot repo. Line numbers are 0-based, as in the real binary. */
export const SAMPLE_FILES: Record<string, string> = {
  "src/app.py": [
    "import os",
    "class Base:",
    "    def run(self): return helper()",
    "class Child(Base):",
    "    def run(self): return helper()",
    "def helper(): return os.getcwd()",
    "",
  ].join("\n"),
  "src/util.js": [
    "function foo() { return bar(); }",
    "function bar() { return 1; }",
    "class Shape {}",
    "class Circle extends Shape {}",
    "",
  ].join("\n"),
  "lib.rs": ["trait T {}", "struct S;", "fn main() { helper(); }", "fn helper() {}", ""].join("\n"),
  "README.md": "# sample\n",
  ".env": "TOKEN=not-a-real-secret\n",
  ".hidden/secret.py": "def secret(): pass\n",
  ".github/workflow.py": "def ci(): pass\n",
};

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export function writeSampleRepo(root: string): void {
  writeFiles(root, SAMPLE_FILES);
}

/** Sorted listing of a tree: "dir/", "file", "link -> target". Does not follow links. */
export function listTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relative(root, full);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8"));
}

export function fileMode(path: string): number {
  return lstatSync(path).mode & 0o777;
}

export type GitRepo = { root: string; git: (...args: string[]) => string; commit: (msg: string) => string };

/** A throwaway git repo on branch main with `files` committed (when any). Config is isolated from the host. */
export function gitRepo(t: Pick<TestContext, "after">, files: Record<string, string> = {}): GitRepo {
  const root = tempDir(t, "codegraph-git-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      encoding: "utf-8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q", "-b", "main");
  writeFiles(root, files);
  if (Object.keys(files).length > 0) commit("initial");
  return { root, git, commit };
}

/**
 * Puts a `git` wrapper first in PATH (restored when the test ends) that records every invocation
 * and then runs the real git. `calls()` returns the argv of each call, without the program name.
 */
export function gitShim(t: Pick<TestContext, "after">): { pathDir: string; calls: () => string[][] } {
  const pathDir = tempDir(t, "codegraph-shim-");
  const log = join(pathDir, "calls.log");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
  const script = `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> '${log}'; done\nprintf '\\001' >> '${log}'\nexec '${real}' "$@"\n`;
  writeFileSync(join(pathDir, "git"), script);
  chmodSync(join(pathDir, "git"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${pathDir}:${saved ?? ""}`;
  t.after(() => {
    process.env.PATH = saved;
  });
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, "utf-8")
          .split("\u0001")
          .filter(Boolean)
          .map((r) => r.split("\0").slice(0, -1))
      : [];
  return { pathDir, calls };
}
