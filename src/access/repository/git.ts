import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

/**
 * Parses `git log --numstat --format=@@<hash>\t<unix>\t<author>` output. Paths are relative
 * to `directory` (git `--relative`); `keep` filters to indexed files.
 */
export function parseLog(output: string, keep: (path: string) => boolean): Omit<GitHistory, "head"> {
  const files = new Map<string, FileHistory & { authorSet: Set<string> }>();
  const pairs = new Map<string, number>();
  let commitFiles: string[] = [];
  let ts = 0;
  let author = "";

  const flush = () => {
    if (commitFiles.length >= 2 && commitFiles.length <= MAX_FILES_PER_COMMIT_FOR_COUPLING) {
      const sorted = [...new Set(commitFiles)].sort(byCodeUnit);
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const key = `${sorted[i]}\u0000${sorted[j]}`;
          pairs.set(key, (pairs.get(key) ?? 0) + 1);
        }
      }
    }
    commitFiles = [];
  };

  for (const line of output.split("\n")) {
    if (line.startsWith("@@")) {
      flush();
      const [, unix, who] = line.slice(2).split("\t");
      ts = Number(unix) || 0;
      author = who ?? "";
      continue;
    }
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    const path = m[3];
    if (!keep(path)) continue;
    const added = m[1] === "-" ? 0 : Number(m[1]);
    const deleted = m[2] === "-" ? 0 : Number(m[2]);
    let f = files.get(path);
    if (!f) {
      f = { commits: 0, churn: 0, authors: 0, lastChange: 0, authorSet: new Set() };
      files.set(path, f);
    }
    f.commits++;
    f.churn += added + deleted;
    f.authorSet.add(author);
    f.lastChange = Math.max(f.lastChange, ts);
    commitFiles.push(path);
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

/** History for the files under `directory` (paths relative to it). Undefined outside git. */
export async function readHistory(directory: string, keep: (path: string) => boolean): Promise<GitHistory | undefined> {
  const head = await gitHead(directory);
  if (!head) return undefined;
  const log = await runGit(directory, [
    "log",
    `--since=${HISTORY_DAYS}.days`,
    "--no-ext-diff",
    "--no-textconv",
    "--no-merges",
    "--no-show-signature",
    "--no-renames",
    "--relative",
    "--numstat",
    "--format=@@%H\t%ct\t%ae",
  ]);
  if (log === undefined) return { head, files: new Map(), coChanges: [] };
  return { head, ...parseLog(log, keep) };
}
