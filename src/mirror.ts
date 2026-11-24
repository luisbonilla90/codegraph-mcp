import {
  type Dirent,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { repoHash } from "./config.ts";

// The upstream binary walks every directory and has no exclude flag. The repo is
// mirrored into a private view (hard links, no copies) and the binary indexes that.
//
// Mirror rules:
//  - Directories whose names start with "." (.git, .claude, .github, …) are left out.
//    Dot *files* (.eslintrc.js, …) are kept.
//  - Symbolic links are resolved and mirrored as their target, but only when the
//    target lives inside the repo and not inside a dot directory. Links that point
//    outside the repo, into a dot directory, are broken, or form a cycle are skipped,
//    so nothing outside the indexed tree can leak into the index.
//  - Anything that is not a file, directory or symlink (sockets, FIFOs) is skipped.

function isInsideRoot(rootReal: string, real: string, isDirectory: boolean): boolean {
  const rel = relative(rootReal, real);
  if (rel === "") return isDirectory;
  if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
  const parts = rel.split(sep);
  const directories = isDirectory ? parts : parts.slice(0, -1);
  return !directories.some((part) => part.startsWith("."));
}

function linkFile(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch {
    // Cross-device or hard links unsupported: fall back to an absolute symlink.
    symlinkSync(from, to);
  }
}

function mirrorDirectory(rootReal: string, src: string, dest: string, ancestors: ReadonlySet<string>): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(src, { withFileTypes: true });
  } catch {
    return; // unreadable directory: index what we can
  }
  for (const entry of entries) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);

    if (entry.isDirectory()) {
      if (entry.name.startsWith(".")) continue;
      const real = realpathSync(from);
      mkdirSync(to);
      mirrorDirectory(rootReal, from, to, new Set(ancestors).add(real));
      continue;
    }

    if (entry.isSymbolicLink()) {
      let real: string;
      let isDirectory: boolean;
      try {
        real = realpathSync(from);
        isDirectory = statSync(real).isDirectory();
      } catch {
        continue; // broken link or ELOOP
      }
      if (isDirectory && entry.name.startsWith(".")) continue;
      if (!isInsideRoot(rootReal, real, isDirectory)) continue;
      if (isDirectory) {
        if (ancestors.has(real)) continue; // cycle back to a directory being mirrored
        mkdirSync(to);
        mirrorDirectory(rootReal, real, to, new Set(ancestors).add(real));
      } else if (statSync(real).isFile()) {
        linkFile(real, to);
      }
      continue;
    }

    if (entry.isFile()) linkFile(from, to);
  }
}

export function mirrorWithoutDotDirectories(sourceRoot: string, dest: string): void {
  const rootReal = realpathSync(sourceRoot);
  mirrorDirectory(rootReal, sourceRoot, dest, new Set([rootReal]));
}

/**
 * Builds a fresh, private (0700) mirror of `sourceRoot` under `viewsDir`. Every call
 * gets its own directory, so concurrent indexing runs never share or delete each
 * other's view. Returns the canonical path of the view. The caller removes it.
 */
export function buildFilteredView(sourceRoot: string, viewsDir: string): string {
  mkdirSync(viewsDir, { recursive: true, mode: 0o700 });
  const viewRoot = realpathSync(mkdtempSync(join(viewsDir, `${repoHash(sourceRoot)}-`)));
  try {
    mirrorWithoutDotDirectories(sourceRoot, viewRoot);
  } catch (error) {
    rmSync(viewRoot, { recursive: true, force: true });
    throw error;
  }
  return viewRoot;
}
