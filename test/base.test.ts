// Base resolution: ref precedence, validation, merge-base and failure modes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, test } from "node:test";
import { resolveBase } from "../src/access/repository/base.ts";
import { BaseError } from "../src/contracts/errors.ts";
import { gitRepo, tempDir } from "./helpers.ts";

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
});
