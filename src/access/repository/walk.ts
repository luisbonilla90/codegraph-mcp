import { execFileSync } from "node:child_process";
import { type Dirent, closeSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { Skipped, SourceFile } from "../../contracts/repository.ts";
import { gitEnv } from "./git.ts";

// Source discovery for the builtin indexer. Safety rules, so nothing outside the indexed tree can
// leak into the index: dot directories are skipped (dot files are kept), symlinks are followed only
// when they resolve inside the repo and outside dot directories, broken links and cycles are cut, and
// anything that is not a file or directory (sockets, FIFOs) is ignored. Dependency/build directories
// are also skipped and file size is capped.

export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyi"]);

export const EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  "bower_components",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  "__pycache__",
  "venv",
  "env",
  "site-packages",
  "vendor",
]);

/** Directory names never indexed: listed ones, dot directories and Python `*.egg-info`. */
export function isExcludedDirectory(name: string): boolean {
  return name.startsWith(".") || EXCLUDED_DIRECTORIES.has(name) || name.endsWith(".egg-info");
}

export const MAX_FILE_BYTES = 1024 * 1024;
/** Lines longer than this count as long; a file mostly made of them is bundled/minified output. */
export const MINIFIED_LINE_CHARS = 1000;
/** How many first bytes of a file are checked to tell whether it is minified. */
export const SNIFF_BYTES = 64 * 1024;

export type WalkResult = { files: SourceFile[]; skipped: Skipped[]; source: "git" | "fs" };

/**
 * True when lines longer than MINIFIED_LINE_CHARS (newline not counted) hold more than half of the
 * bytes of the buffer, so one long string in a normal source file does not drop the whole file.
 */
export function looksMinifiedBuffer(buf: Buffer): boolean {
  let inLongLines = 0;
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i < buf.length && buf[i] !== 10) continue;
    if (i - start > MINIFIED_LINE_CHARS) inLongLines += i - start;
    start = i + 1;
  }
  return inLongLines * 2 > buf.length;
}

/** looksMinifiedBuffer over the first SNIFF_BYTES of a file; false when it cannot be read. */
export function looksMinified(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(SNIFF_BYTES);
    const n = readSync(fd, buf, 0, SNIFF_BYTES, 0);
    return looksMinifiedBuffer(buf.subarray(0, n));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Files git considers part of the work tree under `root` (tracked + untracked, minus ignored),
 * relative to `root`. Undefined when `root` is not inside a git work tree.
 */
export function gitListFiles(root: string): string[] | undefined {
  try {
    const out = execFileSync(
      "git", // NOSONAR(S4036): the user's own git, found on PATH
      [
        "-C",
        root,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "protocol.allow=never",
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ],
      {
        env: gitEnv(),
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return [...new Set(out.toString("utf-8").split("\0").filter(Boolean))];
  } catch {
    return undefined;
  }
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function isInsideRoot(rootReal: string, real: string, isDirectory: boolean): boolean {
  const rel = relative(rootReal, real);
  if (rel === "") return isDirectory;
  if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
  const parts = rel.split(sep);
  const directories = isDirectory ? parts : parts.slice(0, -1);
  return !directories.some(isExcludedDirectory);
}

export function isSourceFile(name: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(name).toLowerCase());
}

export type PathClass = "ok" | "not-source" | "excluded-dir" | "declaration" | "minified";

/** Name-only verdict for a repo-relative "/" path; size and content are checked separately. */
export function classifyPath(rel: string): PathClass {
  if (!isSourceFile(rel)) return "not-source";
  if (rel.split("/").slice(0, -1).some(isExcludedDirectory)) return "excluded-dir";
  if (/\.d\.[cm]?ts$/i.test(rel) || /\.pyi$/i.test(rel)) return "declaration";
  if (/\.min\.[cm]?js$/i.test(rel)) return "minified";
  return "ok";
}

/**
 * Lists indexable source files under `root`, sorted by relative path (deterministic). Inside a
 * git work tree the candidates come from git (so .gitignore'd build output is skipped);
 * otherwise the file system is walked.
 */
export function walkSources(root: string, useGit = true): WalkResult {
  const rootReal = realpathSync(root);
  const files: SourceFile[] = [];
  const skipped: Skipped[] = [];
  // real path -> chosen repo-relative path. A file reached twice (directly and via symlink)
  // is indexed once, under its direct path (else the smallest), independent of readdir order.
  const chosen = new Map<string, string>();
  const candidates = (relPath: string, real: string) => {
    const rel = toPosix(relPath);
    const direct = join(rootReal, relPath) === real;
    const prev = chosen.get(real);
    if (prev === undefined) {
      chosen.set(real, rel);
      return;
    }
    const prevDirect = join(rootReal, prev) === real;
    if ((direct && !prevDirect) || (direct === prevDirect && rel < prev)) chosen.set(real, rel);
  };

  const addFile = (rel: string, real: string) => {
    const cls = classifyPath(rel);
    if (cls === "declaration" || cls === "minified") {
      skipped.push({ rel, reason: cls });
      return;
    }
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(real);
    } catch {
      skipped.push({ rel, reason: "unreadable" });
      return;
    }
    if (st.size > MAX_FILE_BYTES) {
      skipped.push({ rel, reason: "too-large" });
      return;
    }
    if (looksMinified(real)) {
      skipped.push({ rel, reason: "minified" });
      return;
    }
    files.push({ rel, abs: real, size: st.size, mtimeMs: st.mtimeMs });
  };

  const walk = (dir: string, relDir: string, ancestors: ReadonlySet<string>) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const from = join(dir, entry.name);
      const rel = relDir ? join(relDir, entry.name) : entry.name;
      let real: string;
      let isDirectory: boolean;
      if (entry.isDirectory()) {
        real = from;
        isDirectory = true;
      } else if (entry.isSymbolicLink()) {
        try {
          real = realpathSync(from);
          isDirectory = statSync(real).isDirectory();
        } catch {
          continue; // broken link or ELOOP
        }
        if (!isInsideRoot(rootReal, real, isDirectory)) continue;
      } else if (entry.isFile()) {
        if (isSourceFile(entry.name)) candidates(rel, realpathSync(from));
        continue;
      } else {
        continue; // sockets, FIFOs, devices
      }

      if (isDirectory) {
        if (isExcludedDirectory(entry.name)) continue;
        const realDir = realpathSync(real);
        if (ancestors.has(realDir)) continue; // cycle
        walk(realDir, rel, new Set(ancestors).add(realDir));
      } else if (isSourceFile(entry.name) && statSync(real).isFile()) {
        candidates(rel, real);
      }
    }
  };

  const listed = useGit ? gitListFiles(rootReal) : undefined;
  if (listed) {
    // git already applied .gitignore; keep the same safety rules on top of it.
    for (const relPath of listed) {
      const cls = classifyPath(relPath);
      if (cls === "not-source" || cls === "excluded-dir") continue;
      const from = join(rootReal, relPath);
      let real: string;
      try {
        real = lstatSync(from).isSymbolicLink() ? realpathSync(from) : from;
        if (!statSync(real).isFile()) continue;
      } catch {
        continue; // deleted in the work tree, broken link
      }
      if (real !== from && !isInsideRoot(rootReal, real, false)) continue;
      candidates(relPath, real);
    }
  } else {
    walk(rootReal, "", new Set([rootReal]));
  }
  for (const [real, rel] of chosen) addFile(rel, real);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  skipped.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skipped, source: listed ? "git" : "fs" };
}
