// Git history: log parsing (churn, authors, co-changes) and reading a real repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  HISTORY_DAYS,
  gitBlobSha,
  gitEnv,
  gitHead,
  listTree,
  parseLog,
  parseLsTree,
  readBlobs,
  readHistory,
  runGit,
  runGitSync,
} from "../src/access/repository/git.ts";
import { gitRepo, gitShim, tempDir, writeFiles } from "./helpers.ts";

/** `git log -z --numstat` output: each header ends in NUL, and a newline precedes the first record of a commit. */
function zLog(...lines: (string | [added: number, deleted: number, from: string, to: string])[]): string {
  let out = "";
  let first = false;
  for (const line of lines) {
    if (typeof line === "string" && line.startsWith("@@")) {
      out += `${line}\0`;
      first = true;
      continue;
    }
    const record = typeof line === "string" ? line : `${line[0]}\t${line[1]}\t\0${line[2]}\0${line[3]}`;
    out += `${first ? "\n" : ""}${record}\0`;
    first = false;
  }
  return out;
}

const commitsOf = (log: string, keep: (p: string) => boolean = () => true) =>
  Object.fromEntries([...parseLog(log, keep).files].map(([path, f]) => [path, f.commits]));

describe("git history parsing", () => {
  test("commits, churn, authors, last change and co-changes", () => {
    const log = zLog(
      "@@h1\t100\talice@x",
      "1\t2\ta.ts",
      "3\t0\tb.ts",
      "-\t-\timg.png",
      "@@h2\t200\tbob@x",
      "5\t5\ta.ts",
      "1\t1\tb.ts",
      "@@h3\t300\talice@x",
      "1\t0\ta.ts",
      "@@h4\t400\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
      "@@h5\t500\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
      "@@h6\t600\tcarol@x",
      "1\t0\tc.ts",
      "1\t0\td.ts",
    );
    const { files, coChanges } = parseLog(log, (p) => p.endsWith(".ts"));
    assert.deepEqual(files.get("a.ts"), { commits: 3, churn: 14, authors: 2, lastChange: 300 });
    assert.deepEqual(files.get("b.ts"), { commits: 2, churn: 5, authors: 2, lastChange: 200 });
    assert.equal(files.has("img.png"), false);
    assert.deepEqual(coChanges, [
      { a: "c.ts", b: "d.ts", count: 3 },
      { a: "a.ts", b: "b.ts", count: 2 },
    ]);
  });

  test("binary files count as zero churn, odd headers and ties sort deterministically", () => {
    const log = ["@@h1", "-\t-\timg.png", "1\t1\ta.ts", "1\t1\tb.ts", "1\t1\tc.ts"];
    log.push("@@h2\tnotanumber", "1\t1\ta.ts", "1\t1\tb.ts", "1\t1\tc.ts", "junk line");
    const { files, coChanges } = parseLog(zLog(...log), () => true);
    assert.deepEqual(files.get("img.png"), { commits: 1, churn: 0, authors: 1, lastChange: 0 });
    assert.deepEqual(files.get("a.ts")?.lastChange, 0);
    assert.deepEqual(
      coChanges.map((c) => `${c.a}+${c.b}`),
      ["a.ts+b.ts", "a.ts+c.ts", "b.ts+c.ts"],
    );
  });

  test("equal co-change counts are ordered by path whatever the log order", () => {
    const pairs = [
      ["c.ts", "d.ts"],
      ["a.ts", "c.ts"],
      ["a.ts", "b.ts"],
      ["b.ts", "d.ts"],
      ["a.ts", "d.ts"],
    ];
    for (const order of [pairs, [...pairs].reverse()]) {
      const lines: string[] = [];
      for (const [x, y] of order) for (const h of ["h1", "h2"]) lines.push(`@@${h}\t1\ta`, `1\t1\t${x}`, `1\t1\t${y}`);
      assert.deepEqual(
        parseLog(zLog(...lines), () => true).coChanges.map((c) => `${c.a}+${c.b}`),
        ["a.ts+b.ts", "a.ts+c.ts", "a.ts+d.ts", "b.ts+d.ts", "c.ts+d.ts"],
      );
    }
  });

  test("huge commits are ignored for coupling", () => {
    const lines = ["@@h\t1\ta"];
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    lines.push("@@h2\t2\ta");
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    assert.deepEqual(parseLog(zLog(...lines), () => true).coChanges, []);
  });

  test("a chain of renames adds every name's commits to the current one, coupling included", () => {
    const log = zLog(
      "@@h5\t500\tx",
      "1\t0\tc.ts",
      "1\t0\tz.ts",
      "@@h4\t400\ty",
      [1, 1, "b.ts", "c.ts"],
      "@@h3\t300\tx",
      "1\t0\tb.ts",
      "@@h2\t200\tx",
      [2, 0, "a.ts", "b.ts"],
      "@@h1\t100\tz",
      "3\t0\ta.ts",
      "1\t0\tz.ts",
    );
    const { files, coChanges } = parseLog(log, (p) => p === "c.ts" || p === "z.ts");
    assert.deepEqual([...files.keys()].sort(), ["c.ts", "z.ts"]);
    assert.deepEqual(files.get("c.ts"), { commits: 5, churn: 9, authors: 3, lastChange: 500 });
    assert.deepEqual(coChanges, [{ a: "c.ts", b: "z.ts", count: 2 }]);
  });

  test("keep filters on the current name, not on the old one", () => {
    const log = zLog("@@h2", [1, 0, "a.ts", "b.ts"], "@@h1", "1\t0\ta.ts");
    assert.deepEqual(
      commitsOf(log, (p) => p === "a.ts"),
      {},
    );
    assert.deepEqual(
      commitsOf(log, (p) => p === "b.ts"),
      { "b.ts": 2 },
    );
  });

  test("a name reused after a rename keeps its own commits", () => {
    const log = zLog("@@h4", "1\t0\ta.ts", "@@h3", "1\t0\ta.ts", "@@h2", [1, 0, "a.ts", "b.ts"], "@@h1", "1\t0\ta.ts");
    assert.deepEqual(commitsOf(log), { "a.ts": 2, "b.ts": 2 });
  });

  test("a file renamed onto a freed name does not inherit the file that had it before", () => {
    // b.ts was edited and then deleted; later c.ts took its name.
    const log = zLog("@@h3", [1, 0, "c.ts", "b.ts"], "@@h2", "0\t1\tb.ts", "@@h1", "1\t0\tb.ts", "1\t0\tc.ts");
    assert.deepEqual(commitsOf(log), { "b.ts": 2 });
  });

  test("the same rename seen twice (cherry-picked, parallel branches) keeps the older history", () => {
    const log = zLog("@@h3", [1, 0, "a.ts", "b.ts"], "@@h2", [1, 0, "a.ts", "b.ts"], "@@h1", "1\t0\ta.ts");
    assert.deepEqual(commitsOf(log), { "b.ts": 3 });
  });

  test("a swap in one commit resolves from the state before it", () => {
    const log = zLog(
      "@@h2",
      [1, 0, "a.ts", "b.ts"],
      [2, 0, "b.ts", "a.ts"],
      "@@h1",
      "5\t0\ta.ts",
      "@@h0",
      "7\t0\tb.ts",
    );
    const { files } = parseLog(log, () => true);
    assert.deepEqual([files.get("a.ts")?.churn, files.get("b.ts")?.churn], [2 + 7, 1 + 5]);
  });

  test("a rename back to the first name keeps one history", () => {
    const log = zLog("@@h3", [1, 0, "b.ts", "a.ts"], "@@h2", [1, 0, "a.ts", "b.ts"], "@@h1", "1\t0\ta.ts");
    assert.deepEqual(commitsOf(log), { "a.ts": 3 });
  });

  test("pure moves count neither as commits nor for co-change, but do carry history", () => {
    const move = (n: string): [number, number, string, string] => [0, 0, `${n}.ts`, `new/${n}.ts`];
    const log = zLog(
      "@@h3",
      move("a"),
      move("b"),
      "@@h2",
      "1\t0\ta.ts",
      "1\t0\tb.ts",
      "@@h1",
      "1\t0\ta.ts",
      "1\t0\tb.ts",
    );
    const { files, coChanges } = parseLog(log, () => true);
    assert.equal(files.get("new/a.ts")?.commits, 2);
    assert.deepEqual(coChanges, [{ a: "new/a.ts", b: "new/b.ts", count: 2 }]);
    assert.deepEqual(commitsOf(zLog("@@h1", move("a"))), {});
  });

  test("pure moves count towards the size limit for coupling", () => {
    const lines: Parameters<typeof zLog> = [];
    for (const h of ["@@h1", "@@h2"]) {
      lines.push(h, "1\t1\ta.ts", "1\t1\tb.ts");
      for (let i = 0; i < 19; i++) lines.push([0, 0, `${h}/${i}.ts`, `${h}/moved${i}.ts`]);
    }
    const { files, coChanges } = parseLog(zLog(...lines), () => true);
    assert.equal(files.get("a.ts")?.commits, 2);
    assert.deepEqual(coChanges, []);
  });

  test("paths are never taken for headers or records, whatever they contain", () => {
    const odd = ["@@h\t1\tx", "with space.ts", "tab\there.ts", "new\nline.ts", "1\t1\tfake.ts"];
    const log = zLog(
      "@@h2\t200\tx",
      [1, 0, "@@old", "@@h\t1\tx"],
      `1\t0\t${odd[1]}`,
      `1\t0\t${odd[2]}`,
      `1\t0\t${odd[3]}`,
      `1\t0\t${odd[4]}`,
      "@@h1\t100\ty",
      "1\t0\t@@old",
    );
    const { files } = parseLog(log, () => true);
    assert.deepEqual([...files.keys()].sort(), [...odd].sort());
    assert.deepEqual(files.get(odd[0]), { commits: 2, churn: 2, authors: 2, lastChange: 200 });
  });

  test("a truncated rename record is ignored", () => {
    assert.deepEqual(commitsOf("@@h\u00001\t0\t\u0000a.ts"), {});
  });
});

describe("git history from a real repository", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      stdio: "ignore",
    });

  test("readHistory reports per-file history and co-changes; undefined outside git", async (t) => {
    const root = tempDir(t);
    if (await gitHead(root)) return t.skip("tmpdir is inside a git work tree");
    assert.equal(await readHistory(root, () => true), undefined);
    git(root, "init", "-q");
    writeFiles(root, { "a.ts": "1\n", "b.ts": "1\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    writeFiles(root, { "a.ts": "1\n2\n", "b.ts": "1\n2\n" });
    git(root, "commit", "-qam", "two");
    const h = await readHistory(root, (p) => p.endsWith(".ts"));
    assert.equal(h?.head, await gitHead(root));
    assert.deepEqual(h?.files.get("a.ts")?.commits, 2);
    assert.deepEqual(h?.coChanges, [{ a: "a.ts", b: "b.ts", count: 2 }]);
  });

  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");
  const commitCounts = async (root: string) =>
    Object.fromEntries([...((await readHistory(root, () => true))?.files ?? [])].map(([p, f]) => [p, f.commits]));

  test("renames: a to b to c sums the three names; a reused name starts afresh", async (t) => {
    const repo = gitRepo(t, { "a.ts": lines(10) });
    repo.git("mv", "a.ts", "b.ts");
    repo.commit("pure move");
    writeFiles(repo.root, { "b.ts": lines(11) });
    repo.commit("edit b");
    repo.git("mv", "b.ts", "c.ts");
    writeFiles(repo.root, { "c.ts": lines(12) });
    repo.commit("move and edit");
    writeFiles(repo.root, { "a.ts": "unrelated\n" });
    repo.commit("a again");
    assert.deepEqual(await commitCounts(repo.root), { "a.ts": 1, "c.ts": 3 });
  });

  test("renames: the same move committed on two merged branches keeps the history", async (t) => {
    const repo = gitRepo(t, { "a.ts": lines(10) });
    writeFiles(repo.root, { "a.ts": lines(11) });
    repo.commit("edit");
    repo.git("checkout", "-q", "-b", "side");
    repo.git("mv", "a.ts", "b.ts");
    repo.commit("move on side");
    repo.git("checkout", "-q", "main");
    repo.git("mv", "a.ts", "b.ts");
    repo.commit("move on main");
    repo.git("merge", "-q", "--no-ff", "-m", "merge", "side");
    assert.deepEqual(await commitCounts(repo.root), { "b.ts": 2 });
  });

  test("renames: odd paths are read whole", async (t) => {
    const names = [
      "with space.ts",
      "tab\there.ts",
      "new\nline.ts",
      "@@header.ts",
      "ca\u00f1a.ts",
      "a => b.ts",
      "x\n@@y.ts",
    ];
    const repo = gitRepo(t, Object.fromEntries(names.map((n, i) => [`old${i}.ts`, `${i}\n${lines(10)}`])));
    for (const [i, name] of names.entries()) repo.git("mv", `old${i}.ts`, name);
    repo.commit("move");
    for (const [i, name] of names.entries()) writeFiles(repo.root, { [name]: `${i}\n${lines(11)}` });
    repo.commit("edit");
    assert.deepEqual(await commitCounts(repo.root), Object.fromEntries(names.map((n) => [n, 2])));
  });

  test("renames: git reports a swap as two modifications, so history stays with the path", async (t) => {
    const repo = gitRepo(t, { "a.ts": lines(10), "b.ts": "other\n".repeat(10) });
    writeFiles(repo.root, { "a.ts": "other\n".repeat(10), "b.ts": lines(10) });
    repo.commit("swap");
    assert.deepEqual(await commitCounts(repo.root), { "a.ts": 2, "b.ts": 2 });
  });

  test("renames: a file moved into the indexed subfolder shows as added there", async (t) => {
    const repo = gitRepo(t, { "out.ts": lines(10), "sub/a.ts": "a\n" });
    repo.git("mv", "out.ts", "sub/in.ts");
    repo.commit("move in");
    const sub = join(repo.root, "sub");
    assert.deepEqual(await commitCounts(sub), { "a.ts": 1, "in.ts": 1 });
    assert.equal((await readHistory(sub, () => true))?.files.get("in.ts")?.churn, 10);
  });

  test("renames: repo config cannot turn copies into renames or turn detection off", async (t) => {
    for (const value of ["copies", "false"]) {
      const repo = gitRepo(t, { "a.ts": lines(10) });
      repo.git("config", "diff.renames", value);
      writeFiles(repo.root, { "a.ts": lines(11), "copy.ts": lines(10) });
      repo.commit("copy");
      repo.git("mv", "a.ts", "b.ts");
      repo.commit("move");
      writeFiles(repo.root, { "b.ts": lines(12) });
      repo.commit("edit");
      assert.deepEqual(await commitCounts(repo.root), { "b.ts": 3, "copy.ts": 1 }, value);
    }
  });

  test("works without PATH in the parent env; a broken log still yields the head", async (t) => {
    const root = tempDir(t);
    if (await gitHead(root)) return t.skip("tmpdir is inside a git work tree");
    git(root, "init", "-q");
    writeFiles(root, { "a.ts": "1\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    const savedPath = process.env.PATH;
    Reflect.deleteProperty(process.env, "PATH");
    let head: string | undefined;
    try {
      head = await gitHead(root);
    } finally {
      process.env.PATH = savedPath;
    }
    assert.match(head ?? "", /^[0-9a-f]{40}$/);
    // Corrupt the commit object: rev-parse HEAD still answers, git log fails.
    const objects = join(root, ".git", "objects", (head as string).slice(0, 2));
    const obj = join(objects, (head as string).slice(2));
    chmodSync(objects, 0o700);
    chmodSync(obj, 0o600);
    writeFileSync(obj, "garbage");
    const h = await readHistory(root, () => true);
    assert.equal(h?.head, head);
    assert.equal(h?.files.size, 0);
    assert.deepEqual(h?.coChanges, []);
  });
});

describe("git log memory", () => {
  const DAY = 86_400_000;
  /** Noon UTC of today, so that a few hours either way stay in the same day. */
  const noon = () => Math.floor(Date.now() / DAY) * DAY + DAY / 2;
  const logs = (shim: ReturnType<typeof gitShim>) => shim.calls().filter((c) => c.includes("log")).length;
  const all = () => true;

  test("same HEAD and day run git log once; a new commit or a new day runs it again", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const shim = gitShim(t);
    const now = noon();
    const first = await readHistory(repo.root, all, now);
    assert.deepEqual(await readHistory(repo.root, all, now + 3_600_000), first);
    assert.equal(logs(shim), 1);
    await readHistory(repo.root, all, now + DAY);
    assert.equal(logs(shim), 2);
    writeFiles(repo.root, { "a.ts": "1\n2\n" });
    repo.commit("two");
    const after = await readHistory(repo.root, all, now);
    assert.equal(logs(shim), 3);
    assert.equal(after?.files.get("a.ts")?.commits, 2);
    assert.notEqual(after?.head, first?.head);
  });

  test("the window starts 180 days before the current UTC day", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const committed = Number(repo.git("log", "-1", "--format=%ct")) * 1000;
    const lastDay = (Math.floor(committed / DAY) + HISTORY_DAYS) * DAY;
    assert.equal((await readHistory(repo.root, all, lastDay + DAY - 1))?.files.size, 1);
    assert.equal((await readHistory(repo.root, all, lastDay + DAY))?.files.size, 0);
  });

  test("the files kept are chosen on every call, and uncommitted files change nothing", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n", "b.ts": "1\n" });
    const shim = gitShim(t);
    const only = await readHistory(repo.root, (p) => p === "a.ts");
    assert.deepEqual([...(only?.files.keys() ?? [])], ["a.ts"]);
    const before = await readHistory(repo.root, all);
    writeFiles(repo.root, { "new.ts": "1\n" });
    assert.deepEqual(await readHistory(repo.root, all), before);
    assert.deepEqual([...(before?.files.keys() ?? [])].sort(), ["a.ts", "b.ts"]);
    assert.equal(logs(shim), 1);
  });

  test("concurrent reads of one key share one git log", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const shim = gitShim(t);
    const [x, y] = await Promise.all([readHistory(repo.root, all), readHistory(repo.root, all)]);
    assert.deepEqual(x, y);
    assert.equal(x?.files.size, 1);
    assert.equal(logs(shim), 1);
  });

  test("a failed git log is not kept, not even when it was shared", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const head = repo.git("rev-parse", "HEAD").trim();
    const object = join(repo.root, ".git", "objects", head.slice(0, 2), head.slice(2));
    const good = readFileSync(object);
    chmodSync(object, 0o600);
    writeFileSync(object, "garbage");
    const shim = gitShim(t);
    const failed = await Promise.all([readHistory(repo.root, all), readHistory(repo.root, all)]);
    assert.deepEqual(
      failed.map((h) => h?.files.size),
      [0, 0],
    );
    assert.equal(logs(shim), 1);
    writeFileSync(object, good);
    assert.equal((await readHistory(repo.root, all))?.files.size, 1);
    assert.equal(logs(shim), 2);
  });

  test("three logs are kept, the least recently used dropped first", async (t) => {
    const [a, b, c, d] = [1, 2, 3, 4].map(() => gitRepo(t, { "a.ts": "1\n" }).root);
    const shim = gitShim(t);
    const read = async (root: string) => {
      const before = logs(shim);
      await readHistory(root, all);
      return logs(shim) - before;
    };
    assert.deepEqual([await read(a), await read(b), await read(c), await read(a)], [1, 1, 1, 0]);
    assert.equal(await read(d), 1); // drops b
    assert.deepEqual([await read(c), await read(a), await read(d)], [0, 0, 0]);
    assert.equal(await read(b), 1);
  });

  test("a shallow clone that is deepened is read again, its HEAD unmoved", async (t) => {
    const src = gitRepo(t, { "a.ts": "1\n" });
    writeFiles(src.root, { "a.ts": "1\n2\n" });
    src.commit("two");
    const clone = join(tempDir(t, "codegraph-shallow-"), "clone");
    execFileSync("git", ["clone", "-q", "--depth=1", `file://${src.root}`, clone], { stdio: "ignore" });
    assert.equal((await readHistory(clone, all))?.files.get("a.ts")?.commits, 1);
    execFileSync("git", ["-C", clone, "fetch", "-q", "--unshallow"], { stdio: "ignore" });
    assert.equal((await readHistory(clone, all))?.files.get("a.ts")?.commits, 2);
  });
});

describe("git plumbing", () => {
  test("gitEnv isolates config, locks and replace refs", () => {
    const env = gitEnv();
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
    assert.equal(env.GIT_NO_REPLACE_OBJECTS, "1");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  });

  test("runGit and runGitSync return output, or undefined on failure", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const head = repo.git("rev-parse", "HEAD").trim();
    assert.equal((await runGit(repo.root, ["rev-parse", "HEAD"]))?.trim(), head);
    assert.equal(await runGit(repo.root, ["rev-parse", "nope^{commit}"]), undefined);
    assert.equal(runGitSync(repo.root, ["rev-parse", "HEAD"])?.toString().trim(), head);
    assert.equal(runGitSync(repo.root, ["rev-parse", "nope^{commit}"]), undefined);
    assert.equal(
      runGitSync(repo.root, ["cat-file", "--batch"], { input: Buffer.from(`${head}\n`), maxBuffer: 10 }),
      undefined,
    );
  });

  test("parseLsTree handles spaces and newlines in paths, gitlinks and symlinks", () => {
    const sha = "a".repeat(40);
    const out = Buffer.from(
      [
        `100644 blob ${sha}      12\tdir/with space.ts`,
        `100755 blob ${sha}       3\tweird\nname.ts`,
        `120000 blob ${sha}       5\tlink`,
        `160000 commit ${sha}       -\tsub`,
        "",
      ].join("\0"),
    );
    assert.deepEqual(parseLsTree(out), [
      { mode: "100644", type: "blob", sha, size: 12, path: "dir/with space.ts" },
      { mode: "100755", type: "blob", sha, size: 3, path: "weird\nname.ts" },
      { mode: "120000", type: "blob", sha, size: 5, path: "link" },
      { mode: "160000", type: "commit", sha, size: -1, path: "sub" },
    ]);
  });

  test("parseLsTree is undefined, never partial, for a BAD size or an unparsable record", () => {
    const sha = "a".repeat(40);
    const good = `100644 blob ${sha}      12\ta.ts`;
    for (const bad of [`100644 blob ${sha}     BAD\tb.ts`, "garbage"]) {
      assert.equal(parseLsTree(Buffer.from(`${good}\0${bad}\0`)), undefined);
      assert.equal(parseLsTree(Buffer.from(`${bad}\0`)), undefined);
    }
    assert.deepEqual(parseLsTree(Buffer.alloc(0)), []);
  });

  test("listTree is undefined when git exits 0 with a BAD size (newer git, partial clone)", (t) => {
    const dir = tempDir(t, "codegraph-fakegit-");
    const sha = "a".repeat(40);
    const script = `#!/bin/sh\nprintf '100644 blob ${sha}      12\\ta.ts\\000100644 blob ${sha}     BAD\\tb.ts\\000'\n`;
    writeFileSync(join(dir, "git"), script);
    chmodSync(join(dir, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${dir}:${saved ?? ""}`;
    t.after(() => {
      process.env.PATH = saved;
    });
    assert.equal(listTree(dir, "HEAD"), undefined);
  });

  test("listTree from the root and from a subdirectory; undefined for a bad sha", (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n", "src/b.ts": "22\n", "src/deep/c.ts": "3\n", "odd name\nx.ts": "4\n" });
    const all = listTree(repo.root, "HEAD");
    assert.deepEqual(
      all?.map((e) => e.path),
      ["a.ts", "odd name\nx.ts", "src/b.ts", "src/deep/c.ts"],
    );
    assert.equal(all?.find((e) => e.path === "src/b.ts")?.size, 3);
    assert.deepEqual(
      listTree(join(repo.root, "src"), "HEAD")?.map((e) => e.path),
      ["b.ts", "deep/c.ts"],
    );
    assert.equal(listTree(repo.root, "0".repeat(40)), undefined);
  });

  test("readBlobs: contents, empty blob, missing sha, non-blob, dedupe and byte budget", (t) => {
    const repo = gitRepo(t, { "a.txt": "hello\n", "empty.txt": "", "big.txt": "x".repeat(100), "bin.dat": "a\nb\0c" });
    const entries = listTree(repo.root, "HEAD") ?? [];
    const sha = (p: string) => entries.find((e) => e.path === p)?.sha as string;
    const tree = repo.git("rev-parse", "HEAD^{tree}").trim();

    assert.deepEqual(readBlobs(repo.root, [], 1000), new Map());
    const got = readBlobs(
      repo.root,
      [sha("a.txt"), sha("empty.txt"), sha("a.txt"), "1".repeat(40), tree, sha("bin.dat")],
      1000,
    );
    assert.equal(got.get(sha("a.txt"))?.toString(), "hello\n");
    assert.equal(got.get(sha("empty.txt"))?.length, 0);
    assert.deepEqual(got.get(sha("bin.dat")), Buffer.from("a\nb\0c"));
    assert.equal(got.has("1".repeat(40)), false);
    assert.equal(got.has(tree), false);
    assert.equal(got.size, 3);

    const capped = readBlobs(repo.root, [sha("big.txt"), sha("a.txt")], 50);
    assert.deepEqual([...capped.keys()], [sha("a.txt")], "blobs over the budget are skipped");
    assert.equal(readBlobs(join(repo.root, "nope"), [sha("a.txt")], 100).size, 0);
  });

  test("readBlobs never applies filters or textconv", (t) => {
    const repo = gitRepo(t);
    const marker = join(repo.root, "..", `smudge-${process.pid}`);
    repo.git("config", "filter.x.clean", `touch ${marker}; cat`);
    repo.git("config", "filter.x.smudge", `touch ${marker}; cat`);
    writeFiles(repo.root, { ".gitattributes": "*.txt filter=x\n", "a.txt": "v\n" });
    repo.git("add", "-A");
    repo.git("commit", "-qm", "x");
    const sha = (listTree(repo.root, "HEAD") ?? []).find((e) => e.path === "a.txt")?.sha as string;
    assert.equal(readBlobs(repo.root, [sha], 100).get(sha)?.toString(), "v\n");
  });

  test("gitBlobSha matches git for sha1 and sha256 object ids", (t) => {
    const repo = gitRepo(t);
    const file = join(repo.root, "f.txt");
    for (const content of ["", "hello\n", "caf\u00e9\0bin"]) {
      writeFileSync(file, content);
      assert.equal(gitBlobSha(Buffer.from(content), 40), repo.git("hash-object", "f.txt").trim());
    }
    const r256 = tempDir(t);
    execFileSync("git", ["init", "-q", "--object-format=sha256", r256], { stdio: "ignore" });
    writeFileSync(join(r256, "f.txt"), "hello\n");
    const id = execFileSync("git", ["-C", r256, "hash-object", "f.txt"], { encoding: "utf-8" }).trim();
    assert.equal(gitBlobSha(Buffer.from("hello\n"), 64), id);
  });

  test("git log runs without external diff or textconv drivers", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const shim = gitShim(t);
    await readHistory(repo.root, () => true);
    const log = shim.calls().find((c) => c.includes("log")) ?? [];
    assert.ok(log.includes("--no-ext-diff") && log.includes("--no-textconv"));
  });

  /** Executable script at `<dir>/<name>` that records that it ran by touching `<dir>/<name>.ran`. */
  function marker(dir: string, name: string, tail = "exit 1"): { path: string; ran: () => boolean } {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\ntouch '${path}.ran'\n${tail}\n`);
    chmodSync(path, 0o755);
    return { path, ran: () => existsSync(`${path}.ran`) };
  }

  /** A --filter=blob:none file:// clone whose remote program is a marker (lazy fetches would run it). */
  function partialClone(t: Parameters<typeof tempDir>[0]) {
    const src = gitRepo(t, { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" });
    src.git("config", "uploadpack.allowFilter", "true");
    src.git("config", "uploadpack.allowAnySHA1InWant", "true");
    const dir = tempDir(t, "codegraph-partial-");
    const clone = join(dir, "clone");
    execFileSync("git", ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${src.root}`, clone], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "ignore",
    });
    const m = marker(dir, "uploadpack.sh", 'exec git upload-pack "$@"');
    execFileSync("git", ["-C", clone, "config", "remote.origin.uploadpack", m.path]);
    return { clone, m, src };
  }

  test("a partial clone never lazy-fetches: no remote program runs, reads fail cleanly", async (t) => {
    const { clone, m } = partialClone(t);
    assert.equal(listTree(clone, "HEAD"), undefined, "ls-tree --long needs blob sizes that are not local");
    assert.equal(readBlobs(clone, ["a".repeat(40)], 1000).size, 0, "a missing blob is absent from the result");
    const blobSha = execFileSync("git", ["-C", clone, "rev-parse", "HEAD:a.ts"], { encoding: "utf-8" }).trim();
    assert.equal(readBlobs(clone, [blobSha], 1000).size, 0, "missing promisor blob is not fetched");
    const h = await readHistory(clone, () => true);
    assert.equal(h?.files.size, 0, "log --numstat cannot read blobs, history is empty");
    assert.equal(m.ran(), false, "uploadpack program must never run");
  });

  test("git log never runs gpg.program even with log.showSignature and a signed commit", async (t) => {
    const repo = gitRepo(t, { "a.ts": "1\n" });
    const m = marker(tempDir(t), "gpg.sh");
    const tree = repo.git("rev-parse", "HEAD^{tree}").trim();
    const parent = repo.git("rev-parse", "HEAD").trim();
    const raw = [
      `tree ${tree}`,
      `parent ${parent}`,
      `author t <t@example.com> ${Math.floor(Date.now() / 1000)} +0000`,
      `committer t <t@example.com> ${Math.floor(Date.now() / 1000)} +0000`,
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " AAAA",
      " -----END PGP SIGNATURE-----",
      "",
      "signed",
      "",
    ].join("\n");
    const rawFile = join(tempDir(t), "commit.txt");
    writeFileSync(rawFile, raw);
    const signed = repo.git("hash-object", "-t", "commit", "-w", rawFile).trim();
    repo.git("update-ref", "HEAD", signed);
    repo.git("config", "log.showSignature", "true");
    repo.git("config", "gpg.program", m.path);
    await readHistory(repo.root, () => true);
    assert.equal(m.ran(), false, "gpg.program must never run");
  });

  test("readBlobs terminates on malformed batch output", (t) => {
    const dir = tempDir(t, "codegraph-fakegit-");
    writeFileSync(join(dir, "git"), "#!/bin/sh\ncat >/dev/null\nprintf 'garbage without newline'\n");
    chmodSync(join(dir, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${dir}:${saved ?? ""}`;
    t.after(() => {
      process.env.PATH = saved;
    });
    assert.equal(readBlobs(dir, ["a".repeat(40)], 1000).size, 0);
  });
});
