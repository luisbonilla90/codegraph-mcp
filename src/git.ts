import { execFile } from "node:child_process";

// Change history signals for files, from `git log` run locally (never fetches). Author
// identities are reduced to counts: no names or emails leave this module.

export type FileHistory = {
  /** Commits touching the file in the window. */
  commits: number;
  /** Lines added + deleted in the window. */
  churn: number;
  /** Distinct authors in the window. */
  authors: number;
  /** Unix seconds of the most recent commit touching the file. */
  lastChange: number;
};

export type CoChange = { a: string; b: string; count: number };

export type GitHistory = {
  head: string;
  files: Map<string, FileHistory>;
  coChanges: CoChange[];
};

export const HISTORY_DAYS = 180;
/** Commits touching more files than this (mass renames, formatting) say nothing about coupling. */
export const MAX_FILES_PER_COMMIT_FOR_COUPLING = 20;
export const MIN_CO_CHANGES = 2;

function git(directory: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", directory, ...args],
      {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C", GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 256 * 1024 * 1024,
        timeout: 120_000,
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

/** HEAD commit of the repo containing `directory`, or undefined when it is not a git work tree. */
export async function gitHead(directory: string): Promise<string | undefined> {
  return (await git(directory, ["rev-parse", "HEAD"]))?.trim() || undefined;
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
      const sorted = [...new Set(commitFiles)].sort();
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
  const log = await git(directory, [
    "log",
    `--since=${HISTORY_DAYS}.days`,
    "--no-merges",
    "--no-renames",
    "--relative",
    "--numstat",
    "--format=@@%H\t%ct\t%ae",
  ]);
  if (log === undefined) return { head, files: new Map(), coChanges: [] };
  return { head, ...parseLog(log, keep) };
}
