// Base resolution: ref precedence, validation, merge-base and failure modes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveBase } from "../src/access/repository/base.ts";
import { BaseError } from "../src/contracts/errors.ts";
import { gitRepo, gitShim, tempDir } from "./helpers.ts";

async function failure(p: Promise<unknown>): Promise<BaseError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BaseError);
    return e;
  }
  throw new assert.AssertionError({ message: "expected BaseError" });
}

describe("resolveBase", () => {
  test("defaults to main; sha is the merge-base of a diverged feature branch", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    const root = r.commit("second");
    r.git("checkout", "-q", "-b", "feature");
    const head = r.commit("feature work");
    const got = await resolveBase(r.root, {});
    assert.deepEqual(got, { ref: "main", source: "default", refSha: root, sha: root, head });
    r.git("checkout", "-q", "main");
    const tip = r.commit("main moved");
    r.git("checkout", "-q", "feature");
    assert.deepEqual(await resolveBase(r.root, {}), { ref: "main", source: "default", refSha: tip, sha: root, head });
  });

  test("on the base branch itself the merge-base is HEAD", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    const head = r.git("rev-parse", "HEAD").trim();
    const got = await resolveBase(r.root, {});
    assert.equal(got.sha, head);
    assert.equal(got.head, head);
  });

  test("explicit arg beats env beats origin/HEAD beats defaults; local beats origin/", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    const first = r.git("rev-parse", "HEAD").trim();
    r.git("branch", "arg-branch");
    r.git("branch", "env-branch");
    r.commit("two");
    r.git("update-ref", "refs/remotes/origin/main", "HEAD");
    r.git("update-ref", "refs/remotes/origin/trunk", first);
    r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");

    assert.equal((await resolveBase(r.root, { base: "arg-branch", envBase: "env-branch" })).source, "arg");
    const env = await resolveBase(r.root, { envBase: "env-branch" });
    assert.deepEqual([env.ref, env.source], ["env-branch", "env"]);
    const origin = await resolveBase(r.root, {});
    assert.deepEqual([origin.ref, origin.source, origin.refSha], ["origin/trunk", "origin-head", first]);

    r.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    assert.equal((await resolveBase(r.root, {})).ref, "main", "local main before origin/main");
    r.git("branch", "-m", "main", "other");
    assert.equal((await resolveBase(r.root, {})).ref, "origin/main");
  });

  test("a dangling origin/HEAD falls through to the defaults; later default names are tried", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.git("branch", "-m", "main", "develop");
    r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
    const got = await resolveBase(r.root, {});
    assert.deepEqual([got.ref, got.source], ["develop", "default"]);
  });

  test("missing explicit refs are errors, never a fall-through; no default is an error too", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    assert.equal((await failure(resolveBase(r.root, { base: "nope" }))).code, "missing-ref");
    assert.equal((await failure(resolveBase(r.root, { envBase: "nope" }))).code, "missing-ref");
    r.git("branch", "-m", "main", "trunk");
    const none = await failure(resolveBase(r.root, {}));
    assert.equal(none.code, "missing-ref");
    assert.match(none.message, /CODEGRAPH_BASE_BRANCH/);
  });

  test("invalid refs are rejected before git sees them", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    for (const bad of ["--evil", "-x", "a\nb", "a\u0000b", "a\u007fb", "x".repeat(201)]) {
      assert.equal((await failure(resolveBase(r.root, { base: bad }))).code, "invalid-ref", JSON.stringify(bad));
    }
    assert.equal((await failure(resolveBase(r.root, { envBase: "--evil" }))).code, "invalid-ref");
  });

  test("not a repo, or a repo without commits", async (t) => {
    const empty = tempDir(t);
    assert.equal((await failure(resolveBase(empty, {}))).code, "not-a-repo");
    const r = gitRepo(t);
    assert.equal((await failure(resolveBase(r.root, {}))).code, "not-a-repo");
  });

  test("unrelated histories have no merge-base", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.git("checkout", "-q", "--orphan", "island");
    r.commit("island root");
    const e = await failure(resolveBase(r.root, {}));
    assert.equal(e.code, "no-merge-base");
    assert.doesNotMatch(e.message, /shallow/);
  });

  test("a shallow clone that lost the common ancestor says so", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.commit("two");
    r.git("checkout", "-q", "-b", "feature");
    r.commit("three");
    r.git("checkout", "-q", "main");
    r.commit("four");
    const clone = tempDir(t);
    execFileSync("git", ["clone", "-q", "--depth", "1", "--no-single-branch", `file://${r.root}`, `${clone}/c`], {
      stdio: "ignore",
    });
    execFileSync("git", ["-C", `${clone}/c`, "checkout", "-q", "feature"], { stdio: "ignore" });
    const e = await failure(resolveBase(`${clone}/c`, { base: "origin/main" }));
    assert.equal(e.code, "no-merge-base");
    assert.match(e.message, /shallow/);
  });

  /** `feature` shares history with a local `master` only: origin/HEAD points at an unrelated history. */
  function unrelatedOriginHead(t: Parameters<typeof gitRepo>[0]) {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.git("branch", "-m", "main", "master");
    r.git("checkout", "-q", "--orphan", "island");
    const island = r.commit("island root");
    r.git("update-ref", "refs/remotes/origin/main", island);
    r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    r.git("checkout", "-q", "-b", "feature", "master");
    r.git("branch", "-D", "-q", "island");
    return { r, island };
  }

  test("an automatic base without common history is skipped for the next default name", async (t) => {
    const { r } = unrelatedOriginHead(t);
    const sha = r.git("rev-parse", "master").trim();
    const shim = gitShim(t);
    const got = await resolveBase(r.root, {});
    assert.deepEqual(got, {
      ref: "master",
      source: "default",
      refSha: sha,
      sha,
      head: sha,
      skipped: ["origin/main"],
    });
    // origin/HEAD and the default name origin/main are one candidate: one merge-base for it, one for master.
    assert.equal(shim.calls().filter((c) => c.includes("merge-base")).length, 2);
  });

  test("a second name of a commit already tried is recorded without another merge-base", async (t) => {
    const { r, island } = unrelatedOriginHead(t);
    r.git("update-ref", "refs/heads/main", island);
    const shim = gitShim(t);
    const got = await resolveBase(r.root, {});
    assert.deepEqual([got.ref, got.skipped], ["master", ["origin/main", "main"]]);
    assert.equal(shim.calls().filter((c) => c.includes("merge-base")).length, 2);
  });

  test("an explicit base or CODEGRAPH_BASE_BRANCH without common history is not replaced", async (t) => {
    const { r } = unrelatedOriginHead(t);
    for (const o of [{ base: "origin/main" }, { envBase: "origin/main" }]) {
      const e = await failure(resolveBase(r.root, o));
      assert.equal(e.code, "no-merge-base");
      assert.equal(e.message, "HEAD and 'origin/main' share no history");
    }
  });

  test("when no candidate shares history the error lists what was tried", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.git("branch", "develop");
    r.git("checkout", "-q", "--orphan", "island");
    r.commit("island root");
    const e = await failure(resolveBase(r.root, {}));
    assert.equal(e.code, "no-merge-base");
    assert.equal(
      e.message,
      "HEAD shares no history with any base tried: 'main', 'develop'; pass base or set CODEGRAPH_BASE_BRANCH",
    );
  });

  const failed = failure;

  /** A git that, for merge-base only, runs `failure` instead. */
  function breakMergeBase(t: Parameters<typeof gitRepo>[0], failure: string) {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
    const shim = gitShim(t);
    writeFileSync(
      join(shim.pathDir, "git"),
      `#!/bin/sh\necho "$@" >> '${shim.pathDir}/args'\nfor a in "$@"; do if [ "$a" = merge-base ]; then ${failure}; fi; done\nexec '${real}' "$@"\n`,
    );
    return () =>
      readFileSync(join(shim.pathDir, "args"), "utf-8")
        .split("\n")
        .filter((line) => line.includes("merge-base")).length;
  }

  for (const [how, failure] of [
    ["exits 128", "exit 128"],
    ["is killed", "kill -9 $$"],
    ["exits 1 after printing", "echo oops; exit 1"],
  ]) {
    test(`a merge-base that ${how} is an error, not an unrelated history: nothing is skipped`, async (t) => {
      const { r } = unrelatedOriginHead(t);
      const mergeBases = breakMergeBase(t, failure);
      for (const o of [{}, { base: "master" }, { envBase: "master" }]) {
        const e = await failed(resolveBase(r.root, o));
        assert.equal(e.code, "git-failed");
        const ref = "base" in o || "envBase" in o ? "master" : "origin/main";
        assert.equal(e.message, `git failed while looking for the merge-base of HEAD and '${ref}'; retry`);
      }
      assert.equal(mergeBases(), 3, "one per call: no further candidate is tried");
    });
  }

  test("an empty base falls back to CODEGRAPH_BASE_BRANCH", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.git("branch", "env-branch");
    const got = await resolveBase(r.root, { base: "", envBase: "env-branch" });
    assert.deepEqual([got.ref, got.source], ["env-branch", "env"]);
    assert.equal((await resolveBase(r.root, { base: "", envBase: "" })).source, "default");
  });

  test("a shallow clone tries no other candidate", async (t) => {
    const r = gitRepo(t, { "a.ts": "1\n" });
    r.commit("two");
    r.git("checkout", "-q", "-b", "feature");
    r.commit("three");
    r.git("checkout", "-q", "main");
    r.commit("four");
    const clone = tempDir(t);
    execFileSync("git", ["clone", "-q", "--depth", "1", "--no-single-branch", `file://${r.root}`, `${clone}/c`], {
      stdio: "ignore",
    });
    execFileSync("git", ["-C", `${clone}/c`, "checkout", "-q", "feature"], { stdio: "ignore" });
    const shim = gitShim(t);
    const e = await failure(resolveBase(`${clone}/c`, {}));
    assert.equal(
      e.message,
      "HEAD and 'origin/main' share no history (shallow clone: fetch more history, e.g. git fetch --unshallow)",
    );
    assert.equal(shim.calls().filter((c) => c.includes("merge-base")).length, 1);
  });
});
