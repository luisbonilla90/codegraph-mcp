// The `worktree` parameter: validation, one index per worktree, cleanup, the store cap and the `codegraph:` line.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeStores, openStore } from "../src/access/graph-store/stores.ts";
import { indexPathFor, worktreeLocation } from "../src/access/index-access.ts";
import { listWorktrees } from "../src/access/repository/worktrees.ts";
import { TOOLS, callTool, createServer } from "../src/clients/server.ts";
import { ensureBaseIndex } from "../src/managers/base-index.ts";
import { useRoot } from "../src/managers/roots.ts";
import { type ServerDeps, resetFreshness } from "../src/managers/sync.ts";
import type { Config } from "../src/utilities/config.ts";
import { type Logger, NOOP_LOGGER } from "../src/utilities/logger.ts";
import { configFor, fileMode, gitRepo, gitShim, listTree, readJson, tempDir, writeFiles } from "./helpers.ts";

type TestContext = Parameters<typeof tempDir>[0];
type CallResult = { content: { type: string; text: string }[]; isError?: boolean };
type Head = {
  root: string;
  branch: string | null;
  commit: string | null;
  dirty: boolean | null;
  otherWorktrees: number | null;
  notice?: string;
};

const FILES = { "src/a.ts": "export function base() { return 0; }\n", "README.md": "# r\n" };
const LIST = "list_file_entities";
const A = { path: "src/a.ts" };
const HOUR = 3_600_000;

/** Splits what the client receives into the `codegraph:` line (when present) and the rest. */
function split(r: CallResult): { head?: Head; body: string; isError: boolean } {
  assert.equal(r.content.length, 1);
  const all = r.content[0].text;
  const isError = r.isError === true;
  if (!all.startsWith("codegraph: ")) return { body: all, isError };
  const nl = all.indexOf("\n");
  const line = all.slice(0, nl);
  assert.ok(!/[\r\u2028\u2029]/.test(line), "the first line is one physical line");
  return { head: JSON.parse(line.slice("codegraph: ".length)), body: all.slice(nl + 1), isError };
}

/** `now` replaces the clock of the freshness check. */
async function connect(t: TestContext, config: Config, logger?: Logger, now?: () => number) {
  const stores = new Set<object>();
  const deps: ServerDeps = {
    store: async (c) => {
      const s = await openStore(c, logger ?? NOOP_LOGGER);
      stores.add(s);
      return s;
    },
    logger: logger ?? NOOP_LOGGER,
  };
  const server = createServer(config, now ? { ...deps, sync: { ...deps, now } } : deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    split((await client.callTool({ name, arguments: args })) as CallResult);
  /** Names of the entities of src/a.ts, in the configured root or in `worktree`. */
  const names = async (worktree?: string) => {
    const r = await call(LIST, worktree === undefined ? A : { ...A, worktree });
    assert.equal(r.isError, false, r.body);
    return (JSON.parse(r.body) as { name: string }[]).map((e) => e.name);
  };
  return { call, names, stores };
}

const fn = (name: string) => `export function ${name}() { return 0; }\n`;

/** A repo on main; `add` creates a linked worktree on a new branch where src/a.ts holds `<branch>_fn`. */
function repoWithWorktrees(t: TestContext) {
  const repo = gitRepo(t, FILES);
  const parent = tempDir(t);
  const add = (branch: string, path = join(parent, branch)) => {
    repo.git("worktree", "add", "-q", "-b", branch, path);
    writeFiles(path, { "src/a.ts": fn(`${branch.replace(/\W/g, "_")}_fn`) });
    return path;
  };
  const home = join(tempDir(t), "home");
  return { ...repo, parent, home, add };
}

async function setup(t: TestContext, extra: Record<string, string> = {}, branches = ["one"]) {
  const repo = repoWithWorktrees(t);
  const paths = branches.map((b) => repo.add(b));
  const config = configFor(repo.root, repo.home, extra);
  resetFreshness();
  t.after(() => closeStores());
  return { ...repo, paths, config, ...(await connect(t, config)) };
}

const locationOf = (config: Config, root: string) =>
  worktreeLocation(config.homeDir, join(gitDirRoot(config.directory), ".git"), config.repoId, root);
/** The main tree of a test repo, from any of the roots used here. */
function gitDirRoot(directory: string): string {
  const dotGit = join(directory, ".git");
  try {
    const m = /^gitdir: (.*)\/\.git\/worktrees\//.exec(readFileSync(dotGit, "utf-8"));
    return m ? m[1] : directory;
  } catch {
    return directory;
  }
}

const worktreesHome = (config: Config) => join(config.homeDir, "worktrees");

describe("unknown arguments", () => {
  const VALID: Record<string, Record<string, unknown>> = {
    index: {},
    list_file_entities: A,
    list_entity_relationships: { ...A, name: "base" },
    find_entity: { name: "base" },
    impact: A,
    dependencies: A,
    estimate_change: { targets: [A] },
    tests_for: A,
    cypher_read: { query: "MATCH (n:CodeNode) RETURN n.name" },
    diff_vs_base: {},
  };

  test("every tool declares `worktree` and rejects a misspelled key without examining any root", async (t) => {
    const { call, config, paths } = await setup(t);
    assert.deepEqual(
      TOOLS.map((x) => x.name),
      Object.keys(VALID),
    );
    for (const tool of TOOLS) {
      const property = (tool.inputSchema.properties as Record<string, { type: string; description: string }>).worktree;
      assert.equal(property.type, "string", tool.name);
      assert.match(property.description, /codegraph: \{\.\.\.\}/);
      const r = await call(tool.name, { ...VALID[tool.name], worktre: paths[0] });
      assert.equal(r.isError, true, tool.name);
      assert.equal(r.head, undefined, tool.name);
      assert.ok(r.body.startsWith(`Error: Invalid arguments for ${tool.name}: `), r.body);
      assert.match(r.body, /worktre/);
    }
    const nested = await call("estimate_change", { targets: [{ ...A, worktree: paths[0] }] });
    assert.ok(nested.isError && nested.body.startsWith("Error: Invalid arguments for estimate_change: "), nested.body);
    assert.equal(existsSync(config.homeDir), false);
  });

  test("an unknown tool has no first line", async (t) => {
    const { call } = await setup(t);
    assert.deepEqual(await call("nope"), { body: "Unknown tool: nope", isError: true });
  });
});

describe("worktree validation", () => {
  test("a registered worktree is examined, also through a symlink and with a relative gitdir", async (t) => {
    const { names, call, paths, parent, root } = await setup(t);
    assert.deepEqual(await names(paths[0]), ["one_fn"]);
    assert.deepEqual(await names(), ["base"]);
    const link = join(parent, "link");
    symlinkSync(paths[0], link);
    assert.equal((await call(LIST, { ...A, worktree: link })).head?.root, paths[0]);
    const gitdir = join(root, ".git", "worktrees", "one", "gitdir");
    writeFileSync(gitdir, `${relative(dirname(gitdir), join(paths[0], ".git"))}\n`);
    resetFreshness();
    assert.deepEqual(await names(paths[0]), ["one_fn"]);
  });

  test("anything but a registered worktree root of this repo is an error listing the valid roots", async (t) => {
    const s = await setup(t, {}, ["one", "gone", "stolen"]);
    const [one, gone, stolen] = s.paths;
    const other = gitRepo(t, FILES);
    const otherTree = join(s.parent, "other-tree");
    other.git("worktree", "add", "-q", "-b", "x", otherTree);
    rmSync(gone, { recursive: true });
    rmSync(stolen, { recursive: true });
    mkdirSync(stolen);
    writeFiles(stolen, FILES);
    other.git("init", "-q", stolen);
    const plain = tempDir(t);

    const bad = [relative(process.cwd(), one), join(one, "src"), plain, join(plain, "nope"), gone, stolen];
    for (const worktree of [...bad, other.root, otherTree, "", `${one}\0`]) {
      const r = await s.call(LIST, { ...A, worktree });
      assert.equal(r.isError, true, worktree);
      assert.equal(r.head, undefined, worktree);
      assert.match(r.body, /^Invalid worktree: /);
      assert.ok(r.body.includes(JSON.stringify(s.root)) && r.body.includes(JSON.stringify(one)), r.body);
      assert.ok(
        !r.body.includes(`  ${JSON.stringify(gone)}`) && !r.body.includes(`  ${JSON.stringify(stolen)}`),
        r.body,
      );
    }
    assert.equal(existsSync(s.config.homeDir), false, "no query ran, on any root");
  });

  test("passing the configured root, also through a symlink, uses the normal index", async (t) => {
    const { call, root, parent, config } = await setup(t);
    const link = join(parent, "main-link");
    symlinkSync(root, link);
    for (const worktree of [root, link]) {
      const r = await call(LIST, { ...A, worktree });
      assert.equal(r.head?.root, root);
      assert.equal(r.head?.notice, undefined);
    }
    assert.ok(existsSync(indexPathFor(config)));
    assert.equal(existsSync(worktreesHome(config)), false);
  });

  test("a server on a linked worktree keeps its index and can query the main tree and the others", async (t) => {
    const repo = repoWithWorktrees(t);
    const one = repo.add("one");
    const two = repo.add("two");
    const config = configFor(one, repo.home);
    const { names, call } = await connect(t, config);
    assert.deepEqual(await names(), ["one_fn"]);
    assert.deepEqual(await names(one), ["one_fn"]);
    assert.ok(existsSync(indexPathFor(config)));
    assert.equal(existsSync(worktreesHome(config)), false);
    assert.deepEqual(await names(repo.root), ["base"]);
    assert.deepEqual(await names(two), ["two_fn"]);
    assert.equal((await call(LIST, { ...A, worktree: repo.root })).head?.otherWorktrees, 2);
  });

  test("a server on a subfolder cannot take another worktree", async (t) => {
    const repo = repoWithWorktrees(t);
    const one = repo.add("one");
    const sub = join(repo.root, "src");
    const { call } = await connect(t, configFor(sub, repo.home));
    for (const worktree of [one, repo.root]) {
      const r = await call(LIST, { path: "a.ts", worktree });
      assert.equal(r.head, undefined);
      assert.match(r.body, /^Invalid worktree: .*subfolder/);
    }
    assert.equal((await call(LIST, { path: "a.ts", worktree: sub })).isError, false);
    const plain = await call(LIST, { path: "a.ts" });
    assert.deepEqual([plain.head?.root, plain.head?.otherWorktrees], [sub, 1]);
    assert.match(plain.head?.notice ?? "", /subfolder/);
  });

  test("outside git only the configured root can be named", async (t) => {
    const dir = tempDir(t);
    writeFiles(dir, FILES);
    const { call } = await connect(t, configFor(dir, join(tempDir(t), "home")));
    const r = await call(LIST, A);
    assert.deepEqual(r.head, { root: dir, branch: null, commit: null, dirty: null, otherWorktrees: 0 });
    assert.equal((await call(LIST, { ...A, worktree: dir })).isError, false);
    const bad = await call(LIST, { ...A, worktree: tempDir(t) });
    assert.match(bad.body, /^Invalid worktree: .*not a git/);
  });

  test("a bare repo has no main tree", async (t) => {
    const source = gitRepo(t, FILES);
    const bare = join(tempDir(t), "bare", ".git");
    source.git("clone", "-q", "--bare", source.root, bare);
    const tree = join(tempDir(t), "tree");
    source.git("-C", bare, "worktree", "add", "-q", "-b", "w", tree);
    const { call } = await connect(t, configFor(tree, join(tempDir(t), "home")));
    assert.equal((await call(LIST, A)).head?.otherWorktrees, 0);
    const r = await call(LIST, { ...A, worktree: dirname(bare) });
    assert.match(r.body, /^Invalid worktree: /);
  });

  test("an unreadable list is an error with `worktree` and null without it", async (t) => {
    const { call, root, paths } = await setup(t);
    renameSync(join(root, ".git", "worktrees"), join(root, ".git", "worktrees.away"));
    assert.equal((await call(LIST, A)).head?.otherWorktrees, 0, "no directory means no worktrees");
    writeFileSync(join(root, ".git", "worktrees"), "not a directory");
    const r = await call(LIST, { ...A, worktree: paths[0] });
    assert.equal(r.head, undefined);
    assert.match(r.body, /^Invalid worktree: .*cannot read/);
    const plain = await call(LIST, A);
    assert.equal(plain.isError, false);
    assert.equal(plain.head?.otherWorktrees, null);
    assert.ok(plain.head?.notice);
    assert.equal((await call(LIST, { ...A, worktree: root })).isError, false, "cleanup failure is not fatal");
  });

  test("an unreadable entry makes the list incomplete: nothing is counted or removed", async (t) => {
    const { call, names, root, paths, config } = await setup(t, {}, ["one", "two"]);
    await names(paths[1]);
    const folder = locationOf(config, paths[1]).indexDir;
    rmSync(paths[1], { recursive: true });
    rmSync(join(root, ".git", "worktrees", "two"), { recursive: true });
    mkdirSync(join(root, ".git", "worktrees", "broken"));
    assert.deepEqual(await names(paths[0]), ["one_fn"]);
    assert.equal((await call(LIST, A)).head?.otherWorktrees, null);
    assert.ok(existsSync(folder), "nothing removed");
    rmSync(join(root, ".git", "worktrees", "broken"), { recursive: true });
    await names(paths[0]);
    assert.equal(existsSync(folder), false);
  });
});

describe("one index per worktree", () => {
  for (const backend of ["none", "ladybug"]) {
    test(`lives under worktrees/<repo>/<worktree> and leaves the root's files alone (${backend})`, async (t) => {
      const ladybugDir = join(tempDir(t), "lbug");
      const extra = { CODEGRAPH_BACKEND: backend, CODEGRAPH_LADYBUG_DIR: ladybugDir };
      const { call, names, paths, config, home } = await setup(t, extra);
      await call("index");
      const snapshot = () =>
        [join(home, "indexes"), ladybugDir].flatMap((dir) =>
          existsSync(dir)
            ? listTree(dir).map((f) => [
                f,
                createHash("sha256")
                  .update(readFileSync(join(dir, f)))
                  .digest("hex"),
              ])
            : [],
        );
      const before = snapshot();
      await call("index", { worktree: paths[0] });
      assert.deepEqual(await names(paths[0]), ["one_fn"]);
      const diff = await call("diff_vs_base", { worktree: paths[0] });
      assert.deepEqual(JSON.parse(diff.body).files.modified.items, ["src/a.ts"]);
      assert.deepEqual(snapshot(), before);

      const at = locationOf(config, paths[0]);
      const [repoKey] = readdirSync(worktreesHome(config));
      assert.match(repoKey, /^[0-9a-f]{32}$/);
      assert.equal(at.indexDir, join(worktreesHome(config), repoKey, at.key));
      assert.deepEqual(readdirSync(dirname(at.indexDir)), [at.key], "no lock left behind");
      for (const dir of [worktreesHome(config), dirname(at.indexDir), at.indexDir]) assert.equal(fileMode(dir), 0o700);
      const files = readdirSync(at.indexDir);
      assert.ok(files.includes(`${at.key}.json`) && files.includes(`${at.key}.state.json`), String(files));
      assert.ok(files.some((f) => f.startsWith(`${at.key}.base-`)));
      if (backend === "ladybug") {
        assert.match(readdirSync(join(at.indexDir, "ladybug")).join(), /\.lbug/);
        const rows = await call("cypher_read", {
          query:
            "MATCH (n:CodeNode) WHERE n.repo = $repo AND n.kind = 'Function' RETURN n.name AS name, n.repo AS repo",
          worktree: paths[0],
        });
        assert.deepEqual(JSON.parse(rows.body), [{ name: "one_fn", repo: config.repoId }]);
      }
    });
  }

  test("graph tools without a store give today's error, and create nothing", async (t) => {
    const { call, paths, config } = await setup(t);
    const r = await call("find_entity", { name: "x", worktree: paths[0] });
    assert.equal(r.head?.root, paths[0]);
    assert.match(r.body, /^Error: Graph store disabled \(CODEGRAPH_BACKEND=none\)/);
    assert.equal(existsSync(worktreesHome(config)), false);
  });
});

describe("cleanup", () => {
  test("removes the folder of a worktree that is no longer registered, and only that one", async (t) => {
    const { names, paths, config, git } = await setup(t, {}, ["one", "two", "three"]);
    for (const p of paths) await names(p);
    const folders = paths.map((p) => locationOf(config, p).indexDir);
    const repoDir = dirname(folders[0]);
    mkdirSync(join(repoDir, "not-a-hash"));
    const target = tempDir(t);
    writeFiles(target, { keep: "" });
    symlinkSync(target, join(repoDir, "f".repeat(32)));
    const otherRepo = join(worktreesHome(config), "0".repeat(32), "1".repeat(32));
    mkdirSync(otherRepo, { recursive: true });
    git("worktree", "remove", "--force", paths[1]);
    renameSync(paths[2], `${paths[2]}.away`); // still registered: kept

    await names(config.directory);
    assert.deepEqual(folders.map(existsSync), [true, false, true]);
    assert.ok(existsSync(join(repoDir, "not-a-hash")) && existsSync(join(repoDir, "f".repeat(32))));
    assert.ok(existsSync(join(target, "keep")) && existsSync(otherRepo));
  });

  test("skips, without waiting, a folder whose index or base lock is held", async (t) => {
    const { names, paths, config, git } = await setup(t, {}, ["one", "two"]);
    for (const p of paths) await names(p);
    const at = locationOf(config, paths[1]);
    git("worktree", "remove", "--force", paths[1]);
    for (const lock of [`${at.lockBase}.lock`, `${at.lockBase}.base.lock`]) {
      writeFileSync(lock, `${process.pid}:held`);
      await names(paths[0]);
      assert.ok(existsSync(at.indexDir), lock);
      rmSync(lock);
    }
    await names(paths[0]);
    assert.equal(existsSync(at.indexDir), false);
  });

  test("keeps 20: removes the least recently used, never one used in the last hour", async (t) => {
    const branches = Array.from({ length: 23 }, (_, i) => `b${String(i).padStart(2, "0")}`);
    const { names, paths, config } = await setup(t, {}, branches);
    const folders = paths.map((p) => locationOf(config, p).indexDir);
    const age = (i: number, ms: number) => {
      mkdirSync(folders[i], { recursive: true });
      const when = new Date(Date.now() - ms);
      utimesSync(folders[i], when, when);
    };
    for (let i = 0; i < 23; i++) age(i, (40 - i) * HOUR); // b00 oldest
    await names(paths[0]); // using the oldest one makes it recent
    assert.deepEqual(folders.map((f, i) => (existsSync(f) ? "" : branches[i])).filter(Boolean), ["b01", "b02", "b03"]);

    for (let i = 0; i < 23; i++) age(i, HOUR / 2);
    await names(paths[0]);
    assert.equal(folders.filter(existsSync).length, 23, "all used in the last hour");
  });

  test("indexing takes the lock outside the folder before creating it", async (t) => {
    const { names, paths, config } = await setup(t);
    const at = locationOf(config, paths[0]);
    mkdirSync(dirname(at.indexDir), { recursive: true });
    writeFileSync(`${at.lockBase}.lock`, `${process.pid}:held`);
    const pending = names(paths[0]);
    await sleep(400);
    assert.equal(existsSync(at.indexDir), false);
    rmSync(`${at.lockBase}.lock`);
    assert.deepEqual(await pending, ["one_fn"]);
  });

  test("re-checks under the locks: keeps a worktree registered after the call read the list", async (t) => {
    const { add, git, config } = await setup(t);
    // The call's list, read before `two` and `three` were registered: cleanup sees both as unregistered.
    const stale = await listWorktrees(config.directory);
    const [two, three] = [add("two"), add("three")];
    const folders = [two, three].map((root) => locationOf(config, root).indexDir);
    for (const folder of folders) mkdirSync(folder, { recursive: true });
    git("worktree", "remove", "--force", three);
    const cleanUp = () =>
      useRoot(config, { target: config, list: async () => stale }, true, NOOP_LOGGER, async () => undefined);

    await cleanUp();
    assert.deepEqual(folders.map(existsSync), [true, false], "two is registered again, three is not");
    git("worktree", "remove", "--force", two);
    await cleanUp();
    assert.equal(existsSync(folders[0]), false);
  });

  test("a removed index is rebuilt at once, ignoring the recent freshness check", async (t) => {
    const { names, paths, config } = await setup(t);
    await names(paths[0]);
    rmSync(locationOf(config, paths[0]).indexDir, { recursive: true });
    assert.deepEqual(await names(paths[0]), ["one_fn"]);
  });
});

describe("a worktree removed during a call", () => {
  const removed = "Invalid worktree: it was removed while being examined";

  for (const [outcome, fail] of [
    ["an empty answer", false],
    ["an internal error", true],
  ] as const) {
    test(`becomes a clean error, not ${outcome}`, async (t) => {
      const { config, paths, git } = await setup(t, { CODEGRAPH_BACKEND: "ladybug" });
      let opened = 0;
      const store: Parameters<typeof callTool>[3] = {
        logger: NOOP_LOGGER,
        store: async (c) => {
          if (++opened === 2) {
            // the sync is done: the query comes next
            git("worktree", "remove", "--force", paths[0]);
            if (fail) throw new Error("ENOENT: gone");
          }
          return openStore(c);
        },
      };
      const r = await callTool(config, "find_entity", { name: "one_fn", worktree: paths[0] }, store);
      assert.deepEqual(r, { content: [{ type: "text", text: removed }], isError: true });
    });
  }
});

describe("a file missing during a call", () => {
  const changed = "the worktree changed while being examined; retry";

  /** A store that fails with `error` when the query opens it (the sync opens it first). */
  const failingStore = (error: () => Error): Parameters<typeof callTool>[3] => {
    let opened = 0;
    return {
      logger: NOOP_LOGGER,
      store: async (c) => {
        if (++opened === 2) throw error();
        return openStore(c);
      },
    };
  };
  const fsError = (code: string, path?: string) =>
    Object.assign(new Error(`${code}: no such file or directory, open '${path}'`), { code, path });

  test("inside the worktree becomes a clean error without the path", async (t) => {
    const { config, paths } = await setup(t, { CODEGRAPH_BACKEND: "ladybug" });
    for (const code of ["ENOENT", "ENOTDIR"]) {
      resetFreshness();
      const store = failingStore(() => fsError(code, join(paths[0], "src/gone.ts")));
      const r = await callTool(config, "find_entity", { name: "one_fn", worktree: paths[0] }, store);
      assert.deepEqual(r, { content: [{ type: "text", text: changed }], isError: true }, code);
    }
  });

  test("about another path, or on the configured root, stays as it is", async (t) => {
    const { config, paths, root } = await setup(t, { CODEGRAPH_BACKEND: "ladybug" });
    const cases: [string | undefined, Error][] = [
      [paths[0], fsError("ENOENT", join(root, "src/gone.ts"))],
      [paths[0], fsError("ENOENT", `${paths[0]}-sibling/x`)],
      [paths[0], fsError("ENOENT", "git")],
      [paths[0], fsError("ENOENT")],
      [paths[0], fsError("EACCES", join(paths[0], "x"))],
      [undefined, fsError("ENOENT", join(root, "src/gone.ts"))],
    ];
    for (const [worktree, error] of cases) {
      resetFreshness();
      const r = await callTool(
        config,
        "find_entity",
        { name: "one_fn", ...(worktree ? { worktree } : {}) },
        failingStore(() => error),
      );
      assert.equal(r.content[0].text, `Error: ${error.message}`);
    }
  });
});

test("a base index takes its lock before creating the worktree's folder", async (t) => {
  const { paths, config, git } = await setup(t);
  const at = locationOf(config, paths[0]);
  const target = { ...config, directory: paths[0], indexDir: at.indexDir, lockBase: at.lockBase };
  mkdirSync(at.repoDir, { recursive: true });
  writeFileSync(`${at.lockBase}.base.lock`, `${process.pid}:held`);
  const pending = ensureBaseIndex(target, git("rev-parse", "HEAD").trim());
  await sleep(200);
  assert.equal(existsSync(at.indexDir), false);
  rmSync(`${at.lockBase}.base.lock`);
  await pending;
  assert.ok(existsSync(at.indexDir));
});

describe("git children per call", () => {
  // With a freshly checked index list_file_entities runs no git on its own: every child counted is the
  // worktree feature's. Without `worktree`: one rev-parse for the list and branch, plus one to verify the main
  // tree from a linked worktree. With it: also one rev-parse run inside the worktree.
  for (const server of ["main tree", "linked worktree"]) {
    test(`server on the ${server}`, async (t) => {
      const repo = repoWithWorktrees(t);
      const paths = ["one", "two", "three", "four", "five", "six"].map((b) => repo.add(b));
      const linked = server === "linked worktree";
      const root = linked ? paths[0] : repo.root;
      const other = paths[1];
      // A frozen clock keeps the first check of each root trusted, however slow the machine.
      const { call } = await connect(t, configFor(root, repo.home), undefined, () => 1000);
      await call(LIST, A);
      await call(LIST, { ...A, worktree: other });
      const shim = gitShim(t);
      const children = async (args: Record<string, unknown>) => {
        const before = shim.calls().length;
        const r = await call(LIST, { ...A, ...args });
        assert.equal(r.isError, false, r.body);
        return { n: shim.calls().length - before, head: r.head };
      };
      const extra = linked ? 1 : 0;
      assert.equal((await children({})).n, 1 + extra);
      assert.equal((await children({ worktree: root })).n, 1 + extra);
      assert.equal((await children({ worktree: other })).n, 2 + extra);
      assert.ok(shim.calls().every((c) => c.includes("rev-parse")));

      // Nothing is kept between calls.
      repo.add("seven");
      repo.git("-C", other, "checkout", "-q", "-b", "renamed");
      const next = await children({ worktree: other });
      assert.deepEqual([next.head?.otherWorktrees, next.head?.branch], [7, "renamed"]);
      repo.git("worktree", "remove", "--force", paths[2]);
      assert.equal((await children({})).head?.otherWorktrees, 6);
    });
  }

  test("a repo without commits, where one rev-parse cannot answer all, has a null branch", async (t) => {
    const repo = gitRepo(t);
    writeFiles(repo.root, FILES);
    const { call } = await connect(t, configFor(repo.root, join(tempDir(t), "home")));
    const { head } = await call(LIST, A);
    assert.deepEqual([head?.branch, head?.commit, head?.dirty, head?.otherWorktrees], [null, null, null, 0]);
  });
});

describe("open stores", () => {
  test("five worktrees at once, twice: right answers and at most two worktree readers left open", async (t) => {
    const branches = ["w1", "w2", "w3", "w4", "w5"];
    const { call, paths, stores } = await setup(t, { CODEGRAPH_BACKEND: "ladybug" }, branches);
    await call("find_entity", { name: "base" });
    const [rootStore] = stores;
    const readers = () =>
      [...stores]
        .filter((s) => s !== rootStore)
        .reduce((n, s) => n + (s as { readers: Map<string, unknown> }).readers.size, 0);
    for (let round = 0; round < 2; round++) {
      await Promise.all(
        paths.flatMap((worktree, i) =>
          ["impact", "diff_vs_base", "find_entity"].map(async (tool) => {
            const own = `${branches[i]}_fn`;
            const args = tool === "find_entity" ? { name: own } : tool === "impact" ? A : {};
            const r = await call(tool, { ...args, worktree });
            assert.equal(r.isError, false, r.body);
            assert.equal(r.head?.root, worktree);
            if (tool === "find_entity")
              assert.deepEqual(
                JSON.parse(r.body).map((e: { qname: string }) => e.qname),
                [own],
              );
            if (tool === "diff_vs_base") {
              assert.deepEqual(
                JSON.parse(r.body).entities.added.items.map((e: { qname: string }) => e.qname),
                [`${branches[i]}_fn`],
              );
            }
          }),
        ),
      );
      assert.ok(readers() <= 2, `${readers()} worktree readers open`);
      assert.ok(readers() > 0);
    }
    assert.equal((rootStore as { readers: Map<string, unknown> }).readers.size, 1, "the root's store stays open");
  });
});

describe("the codegraph: line", () => {
  test("keys in order, branch, detached HEAD, and the body is today's answer byte for byte", async (t) => {
    const { call, config, root, git, paths } = await setup(t);
    const commit = git("rev-parse", "HEAD").trim();
    const r = await call(LIST, A);
    assert.deepEqual(Object.keys(r.head ?? {}), ["root", "branch", "commit", "dirty", "otherWorktrees", "notice"]);
    assert.deepEqual(
      [r.head?.root, r.head?.branch, r.head?.commit, r.head?.dirty, r.head?.otherWorktrees],
      [root, "main", commit, false, 1],
    );
    assert.match(r.head?.notice ?? "", /[Oo]nly this root was examined.*worktree/);
    assert.equal(r.body, (await callTool(config, LIST, A)).content[0].text);
    const given = await call(LIST, { ...A, worktree: paths[0] });
    assert.deepEqual(Object.keys(given.head ?? {}), ["root", "branch", "commit", "dirty", "otherWorktrees"]);
    assert.deepEqual([given.head?.branch, given.head?.dirty, given.head?.otherWorktrees], ["one", true, 1]);
    git("checkout", "-q", "--detach");
    assert.equal((await call(LIST, A)).head?.branch, null);
  });

  test("dirty belongs to the index consulted; unindexed files do not count", async (t) => {
    const { call, root, git, commit } = await setup(t);
    const state = async () => {
      resetFreshness();
      const { head } = await call(LIST, A);
      return [head?.commit, head?.dirty];
    };
    const first = git("rev-parse", "HEAD").trim();
    writeFiles(root, { "README.md": "# changed\n", "notes.txt": "x\n" });
    assert.deepEqual(await state(), [first, false]);
    const diff = await call("diff_vs_base");
    assert.equal(JSON.parse(diff.body).head.dirty, false);
    writeFiles(root, { "src/a.ts": fn("edited") });
    assert.deepEqual(await state(), [first, true]);
    const second = commit("edit");
    assert.deepEqual(await state(), [second, false], "committing without editing");
  });

  test("on text answers and on errors raised after validation", async (t) => {
    const { call, paths } = await setup(t);
    const indexed = await call("index");
    assert.ok(indexed.head);
    assert.match(indexed.body, /^Indexed\.\nstdout: /);
    const missing = await call(LIST, { path: "nope.ts", worktree: paths[0] });
    assert.deepEqual([missing.head?.root, missing.body, missing.isError], [paths[0], "File not found: nope.ts", true]);
    const badRef = await call("diff_vs_base", { base: "nope" });
    assert.ok(badRef.head && badRef.isError);
  });

  test("diff_vs_base with no changes says other branches were not compared", async (t) => {
    const { call, root, paths, git, commit } = await setup(t);
    const clean = await call("diff_vs_base");
    assert.match(clean.head?.notice ?? "", /other branches were not compared/i);
    assert.ok(!clean.body.includes("were not compared"));
    assert.equal((await call("diff_vs_base", { worktree: root })).head?.notice, undefined);
    const branch = await call("diff_vs_base", { worktree: paths[0] });
    assert.equal(branch.head?.notice, undefined);
    writeFiles(root, { "src/a.ts": fn("edited") });
    assert.doesNotMatch((await call("diff_vs_base")).head?.notice ?? "", /were not compared/);
    // A committed change that only outsideGraph sees is still a change.
    git("checkout", "-q", "--", "src/a.ts");
    git("checkout", "-q", "-b", "docs");
    writeFiles(root, { "README.md": "# docs\n" });
    commit("docs");
    resetFreshness();
    assert.doesNotMatch((await call("diff_vs_base", { base: "main" })).head?.notice ?? "", /were not compared/);
  });

  test("no notice without other worktrees", async (t) => {
    const { call } = await setup(t, {}, []);
    assert.equal((await call(LIST, A)).head?.notice, undefined);
  });

  test("one physical line for any path", async (t) => {
    const repo = repoWithWorktrees(t);
    const odd = repo.add("odd", join(repo.parent, 'a\nb\u2028c\u2029d "e"'));
    const { call } = await connect(t, configFor(repo.root, repo.home));
    const r = await call(LIST, { ...A, worktree: odd });
    assert.equal(r.head?.root, odd);
    assert.equal(r.head?.branch, "odd");
  });

  test("no log line holds a worktree path", async (t) => {
    const s = await setup(t, { CODEGRAPH_BACKEND: "ladybug" }, ["secretbranch"]);
    const lines: string[] = [];
    const logger: Logger = { level: "debug", event: (...e) => void lines.push(JSON.stringify(e)), close() {} };
    const { call } = await connect(t, s.config, logger);
    const [worktree] = s.paths;
    await call("index", { worktree });
    await call("impact", { path: "nope.ts", worktree });
    await call("diff_vs_base", { base: "nope", worktree });
    await call("cypher_read", { query: "MATCH (n) DELETE n", worktree });
    await call(LIST, { ...A, worktree: join(worktree, "src") });
    rmSync(join(worktree, "src"), { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /nowhere\n");
    await call("diff_vs_base", { worktree });
    assert.ok(lines.length > 5);
    assert.deepEqual(
      lines.filter((l) => l.includes("secretbranch") || l.includes(s.parent)),
      [],
    );
  });
});

test("the state file records dirty for a worktree index", async (t) => {
  const { names, paths, config } = await setup(t);
  await names(paths[0]);
  const at = locationOf(config, paths[0]);
  assert.equal((readJson(join(at.indexDir, `${at.key}.state.json`)) as { dirty: boolean }).dirty, true);
});
