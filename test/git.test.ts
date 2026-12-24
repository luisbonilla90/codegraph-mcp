// Git history: log parsing (churn, authors, co-changes) and reading a real repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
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

describe("git history parsing", () => {
  test("commits, churn, authors, last change and co-changes", () => {
    const log = [
      "@@h1\t100\talice@x",
      "",
      "1\t2\ta.ts",
      "3\t0\tb.ts",
      "-\t-\timg.png",
      "@@h2\t200\tbob@x",
      "",
      "5\t5\ta.ts",
      "1\t1\tb.ts",
      "@@h3\t300\talice@x",
      "",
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
    ].join("\n");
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
    const { files, coChanges } = parseLog(log.join("\n"), () => true);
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
        parseLog(lines.join("\n"), () => true).coChanges.map((c) => `${c.a}+${c.b}`),
        ["a.ts+b.ts", "a.ts+c.ts", "a.ts+d.ts", "b.ts+d.ts", "c.ts+d.ts"],
      );
    }
  });

  test("huge commits are ignored for coupling", () => {
    const lines = ["@@h\t1\ta"];
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    lines.push("@@h2\t2\ta");
    for (let i = 0; i < 30; i++) lines.push(`1\t1\tf${i}.ts`);
    assert.deepEqual(parseLog(lines.join("\n"), () => true).coChanges, []);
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
