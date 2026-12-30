import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CoChange, FileHistory, GitHistory } from "../../contracts/repository.ts";
import { byCodeUnit } from "../../utilities/compare.ts";

// Change history signals for files, from `git log` run locally (never fetches). Author
// identities are reduced to counts: no names or emails leave this module.

export const HISTORY_DAYS = 180;
/** Commits touching more files than this (mass renames, formatting) say nothing about coupling. */
export const MAX_FILES_PER_COMMIT_FOR_COUPLING = 20;
export const MIN_CO_CHANGES = 2;

/**
 * Environment for every git child: minimal (no inherited GIT_* variables, HOME unreadable) plus
 * switches that keep user/system config, optional locks and replace refs out of the picture.
 */
export function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    // Partial clones must never fetch missing objects (network, remote.*.uploadpack, ssh/credential helpers).
    GIT_NO_LAZY_FETCH: "1",
  };
}

/** Leading `-c` options for every git child; `protocol.allow=never` backs up GIT_NO_LAZY_FETCH on older gits. */
const GIT_CONFIG_ARGS = ["-c", "protocol.allow=never"];

/** Runs git in `directory`; resolves to stdout, or undefined on any failure. */
export function runGit(directory: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git", // NOSONAR(S4036): the user's own git, found on PATH
      ["-C", directory, ...GIT_CONFIG_ARGS, ...args],
      { env: gitEnv(), maxBuffer: 256 * 1024 * 1024, timeout: 120_000 },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

/**
 * Merge-base of two commits. Null when they share no history, which git says by exiting with 1 and printing
 * nothing; undefined when git failed in any other way (signal, timeout, corrupt repository).
 */
export function gitMergeBase(directory: string, a: string, b: string): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git", // NOSONAR(S4036): the user's own git, found on PATH
      ["-C", directory, ...GIT_CONFIG_ARGS, "merge-base", a, b],
      { env: gitEnv(), timeout: 120_000 },
      (error, stdout) => {
        if (!error) resolve(stdout.trim() || undefined);
        else resolve(error.code === 1 && stdout === "" ? null : undefined);
      },
    );
  });
}

/** Synchronous git returning raw stdout, or undefined on any failure (including output over maxBuffer). */
export function runGitSync(
  directory: string,
  args: string[],
  o: { input?: Buffer; maxBuffer?: number } = {},
): Buffer | undefined {
  try {
    return execFileSync(/* NOSONAR: user's git */ "git", ["-C", directory, ...GIT_CONFIG_ARGS, ...args], {
      env: gitEnv(),
      input: o.input,
      maxBuffer: o.maxBuffer ?? 256 * 1024 * 1024,
      timeout: 120_000,
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

export type TreeEntry = { mode: string; type: string; sha: string; size: number; path: string };

/**
 * Parses `git ls-tree -r -z --long` output. Size is -1 for entries without one (gitlinks).
 * Undefined, never a partial list, if any record cannot be parsed (e.g. a `BAD` size).
 */
export function parseLsTree(out: Buffer): TreeEntry[] | undefined {
  const entries: TreeEntry[] = [];
  for (const record of out.toString("utf-8").split("\0")) {
    if (!record) continue;
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!m) return undefined;
    entries.push({ mode: m[1], type: m[2], sha: m[3], size: m[4] === "-" ? -1 : Number(m[4]), path: m[5] });
  }
  return entries;
}

/**
 * Every entry of commit/tree `sha` under `directory` (paths relative to it when it is a
 * subdirectory of the repo). Undefined when git fails or the output cannot be fully parsed,
 * including a partial clone whose blob sizes are not local (git never fetches them: it either
 * fails or, in newer versions, prints `BAD` as the size).
 */
export function listTree(directory: string, sha: string): TreeEntry[] | undefined {
  const out = runGitSync(directory, ["ls-tree", "-r", "-z", "--long", sha]);
  return out && parseLsTree(out);
}

/**
 * Raw contents of blobs by sha through one `cat-file --batch` (no filters, no textconv). Missing
 * shas are absent from the result; blobs that would push the total over `totalBytes` are skipped.
 */
export function readBlobs(directory: string, shas: string[], totalBytes: number): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  const unique = [...new Set(shas)];
  if (unique.length === 0) return result;
  const out = runGitSync(directory, ["cat-file", "--batch"], {
    input: Buffer.from(`${unique.join("\n")}\n`),
    maxBuffer: totalBytes + unique.length * 256 + 1024 * 1024,
  });
  if (!out) return result;
  let used = 0;
  let pos = 0;
  while (pos < out.length) {
    const nl = out.indexOf(10, pos);
    if (nl < 0) break; // malformed output: no header terminator
    const [sha, type, size] = out.toString("latin1", pos, nl).split(" ");
    pos = nl + 1;
    if (type === undefined || size === undefined) continue; // "<sha> missing"
    const end = pos + Number(size);
    if (type === "blob" && used + Number(size) <= totalBytes) {
      result.set(sha, Buffer.from(out.subarray(pos, end)));
      used += Number(size);
    }
    pos = end + 1;
  }
  return result;
}

/** Git object id of a blob: sha256 when `hexLength` is 64, sha1 otherwise. */
export function gitBlobSha(content: Buffer, hexLength: number): string {
  return createHash(hexLength === 64 ? "sha256" : "sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
}

/** HEAD commit of the repo containing `directory`, or undefined when it is not a git work tree. */
export async function gitHead(directory: string): Promise<string | undefined> {
  return (await runGit(directory, ["rev-parse", "HEAD"]))?.trim() || undefined;
}

type Numstat = { added: string; deleted: string; path: string; from?: string };

/**
 * Splits `git log -z --numstat` output into commit headers and file records, newest first.
 * A record is `added\tdeleted\tpath`; a rename leaves the path empty and is followed by the old
 * and the new path as two fields of their own, taken here as they are: a path is never read as a
 * header or a record, whatever it contains.
 */
function* logRecords(output: string): Generator<{ header: string } | Numstat> {
  const fields = output.split("\0");
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].startsWith("@@")) {
      yield { header: fields[i].slice(2) };
      continue;
    }
    // git puts a newline between a header and the first record of its commit.
    const m = /^\n?(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!m) continue;
    const [, added, deleted, path] = m;
    if (path) {
      yield { added, deleted, path };
      continue;
    }
    const from = fields[++i];
    const to = fields[++i];
    if (from && to) yield { added, deleted, from, path: to };
  }
}

/**
 * Follows files back through renames while the log is read from newest to oldest. Maps a path, as
 * of the commit being read, to the name its file has now; null when that file is gone and the name
 * belongs to another one.
 */
function renameTracker() {
  const names = new Map<string, string | null>();
  const current = (path: string): string | null => {
    const name = names.get(path);
    return name === undefined ? path : name;
  };
  /**
   * Current name of the file a record is about. With no live target, an old name that already leads
   * to a file keeps doing so: the same rename seen twice (cherry-picked, parallel branches) must
   * not drop the history before it.
   */
  const fileOf = (r: Numstat): string | null =>
    current(r.path) ?? (r.from === undefined ? null : (names.get(r.from) ?? null));
  /** Moves to the commits before one that made these renames. */
  const rewind = (renames: Numstat[]) => {
    // All targets are resolved from the state before the commit is undone, so swaps work.
    const olds = renames.map((r) => [r.from as string, fileOf(r)] as const);
    // Whatever older commits call by a new name is an earlier file, unless renamed from it below.
    for (const r of renames) names.set(r.path, null);
    for (const [from, name] of olds) names.set(from, name);
  };
  return { fileOf, rewind };
}

/**
 * Parses `git log -M -z --numstat --format=@@<hash>\t<unix>\t<author>` output. Paths are relative
 * to `directory` (git `--relative`). Commits made under earlier names count for the current name of
 * the file, and `keep` filters on that current name. A pure move (a rename with no line changed)
 * is no commit of the file and couples it with nothing, but does count towards the size of its
 * commit: a reorganisation says nothing about coupling.
 */
export function parseLog(output: string, keep: (path: string) => boolean): Omit<GitHistory, "head"> {
  const files = new Map<string, FileHistory & { authorSet: Set<string> }>();
  const pairs = new Map<string, number>();
  const tracker = renameTracker();
  let renames: Numstat[] = [];
  /** Kept files of the commit, and among them the ones it changed (not merely moved). */
  const touched = new Set<string>();
  const changed = new Set<string>();
  let ts = 0;
  let author = "";

  const flush = () => {
    if (touched.size <= MAX_FILES_PER_COMMIT_FOR_COUPLING) {
      const sorted = [...changed].sort(byCodeUnit);
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const key = `${sorted[i]}\u0000${sorted[j]}`;
          pairs.set(key, (pairs.get(key) ?? 0) + 1);
        }
      }
    }
    tracker.rewind(renames);
    renames = [];
    touched.clear();
    changed.clear();
  };

  for (const record of logRecords(output)) {
    if ("header" in record) {
      flush();
      const [, unix, who] = record.header.split("\t");
      ts = Number(unix) || 0;
      author = who ?? "";
      continue;
    }
    if (record.from !== undefined) renames.push(record);
    const path = tracker.fileOf(record);
    if (path === null || !keep(path)) continue;
    touched.add(path);
    if (record.from !== undefined && record.added === "0" && record.deleted === "0") continue;
    changed.add(path);
    const added = record.added === "-" ? 0 : Number(record.added);
    const deleted = record.deleted === "-" ? 0 : Number(record.deleted);
    let f = files.get(path);
    if (!f) {
      f = { commits: 0, churn: 0, authors: 0, lastChange: 0, authorSet: new Set() };
      files.set(path, f);
    }
    f.commits++;
    f.churn += added + deleted;
    f.authorSet.add(author);
    f.lastChange = Math.max(f.lastChange, ts);
  }
  flush();

  const out = new Map<string, FileHistory>();
  for (const [path, f] of files) {
    out.set(path, { commits: f.commits, churn: f.churn, authors: f.authorSet.size, lastChange: f.lastChange });
  }
  const coChanges: CoChange[] = [];
  for (const [key, count] of pairs) {
    if (count < MIN_CO_CHANGES) continue;
    const [a, b] = key.split("\u0000");
    coChanges.push({ a, b, count });
  }
  coChanges.sort((x, y) => y.count - x.count || (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : 1));
  return { files: out, coChanges };
}

/** How many `git log` outputs are kept, least recently used dropped first. */
export const HISTORY_CACHE_ENTRIES = 3;
const DAY_MS = 86_400_000;

/**
 * Files of the git directory that can change what `git log` prints for the same HEAD: the shallow
 * boundary and grafts change the commits walked; attributes and config change how they are diffed.
 */
const LOG_INPUTS = ["shallow", "info/grafts", "info/attributes", "config", "config.worktree"];

/**
 * `git log` outputs of this process, oldest use first. They hold author emails: they stay in memory
 * and never leave this module. A pending read is shared; a failed one is dropped.
 */
const logCache = new Map<string, Promise<string | undefined>>();

function fingerprint(gitDir: string): string {
  const hash = createHash("sha256");
  for (const name of LOG_INPUTS) {
    let content: Buffer | undefined;
    try {
      content = readFileSync(join(gitDir, name));
    } catch {
      content = undefined; // absent (the usual case) or unreadable
    }
    hash.update(`${content?.length ?? -1}\0`).update(content ?? "");
  }
  return hash.digest("hex");
}

/** The log from `head` back to `since`, run once per `key` while it stays among the latest used. */
function cachedLog(key: string, directory: string, head: string, since: string): Promise<string | undefined> {
  let log = logCache.get(key);
  logCache.delete(key); // re-inserted below, as the latest used
  if (!log) {
    log = runGit(directory, [
      "log",
      `--since=${since}`,
      "--no-ext-diff",
      "--no-textconv",
      "--no-merges",
      "--no-show-signature",
      "-M",
      "--relative",
      "--numstat",
      "-z",
      "--format=@@%H\t%ct\t%ae",
      head,
      "--",
    ]);
    const started = log;
    void started.then((output) => {
      if (output === undefined && logCache.get(key) === started) logCache.delete(key);
    });
  }
  logCache.set(key, log);
  if (logCache.size > HISTORY_CACHE_ENTRIES) logCache.delete(logCache.keys().next().value as string);
  return log;
}

/**
 * History for the files under `directory` (paths relative to it). Undefined outside git.
 *
 * The window starts HISTORY_DAYS before the current UTC day, so the log depends on the day and not
 * on the hour, and `git log` is not run again while the directory, HEAD, the day and LOG_INPUTS
 * stay the same. `.gitattributes` files of the work tree are not watched: a change to how they mark
 * a file (binary, say) shows up with the next commit, day or process.
 */
export async function readHistory(
  directory: string,
  keep: (path: string) => boolean,
  now: number = Date.now(),
): Promise<GitHistory | undefined> {
  const found = await runGit(directory, ["rev-parse", "HEAD", "--git-common-dir"]);
  if (found === undefined) return undefined;
  const newline = found.indexOf("\n");
  const head = found.slice(0, newline);
  const gitDir = resolve(directory, found.slice(newline + 1, -1));
  const since = new Date((Math.floor(now / DAY_MS) - HISTORY_DAYS) * DAY_MS).toISOString();
  const key = [directory, head, since, fingerprint(gitDir)].join("\0");
  const log = await cachedLog(key, directory, head, since);
  if (log === undefined) return { head, files: new Map(), coChanges: [] };
  return { head, ...parseLog(log, keep) };
}
