import { join } from "node:path";
import ts from "typescript";
import type { CommitSources, IndexFs } from "../../../contracts/repository.ts";
import { byCodeUnit } from "../../../utilities/compare.ts";

/** Decodes like ts.sys.readFile: UTF-8 BOM stripped, UTF-16 (either endianness) by BOM, else UTF-8. */
function decode(buf: Buffer): string {
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(0, buf.length & ~1));
    swapped.swap16();
    return swapped.toString("utf16le", 2);
  }
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le", 2);
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString("utf-8", 3);
  return buf.toString("utf-8");
}

/** Directory (tree-relative, "" = root) -> names of its subdirectories, for every ancestor of `paths`. */
function directoryIndex(paths: Iterable<string>): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>([["", new Set()]]);
  for (const path of paths) {
    let dir = "";
    const parts = path.split("/");
    for (const name of parts.slice(0, -1)) {
      const sub = dir === "" ? name : `${dir}/${name}`;
      (children.get(dir) as Set<string>).add(name); // ancestors are created before their children
      if (!children.has(sub)) children.set(sub, new Set());
      dir = sub;
    }
  }
  return children;
}

/**
 * TypeScript host overlay: paths inside `root` (outside node_modules) are answered from the tree
 * of `commit` only, so files on disk that the commit does not contain are invisible; paths outside
 * `root` and node_modules directories come from disk. Blob text is decoded once, like
 * ts.sys.readFile.
 */
export function commitFs(root: string, commit: CommitSources): IndexFs {
  const dirs = directoryIndex(commit.paths);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  /** Tree-relative path, or undefined when the path is served from disk. */
  const relOf = (p: string): string | undefined => {
    if (p === root) return "";
    if (!p.startsWith(prefix)) return undefined;
    const rel = p.slice(prefix.length);
    return rel.split("/").includes("node_modules") ? undefined : rel;
  };
  const decoded = new Map<string, string | undefined>();
  const readBlob = (rel: string): string | undefined => {
    if (!commit.paths.has(rel)) return undefined;
    if (!decoded.has(rel)) {
      const buf = commit.read(rel);
      decoded.set(rel, buf && decode(buf));
    }
    return decoded.get(rel);
  };
  return {
    fileExists: (p) => {
      const rel = relOf(p);
      return rel === undefined ? ts.sys.fileExists(p) : commit.paths.has(rel);
    },
    readFile: (p) => {
      const rel = relOf(p);
      return rel === undefined ? ts.sys.readFile(p) : readBlob(rel);
    },
    directoryExists: (p) => {
      const rel = relOf(p);
      return rel === undefined ? ts.sys.directoryExists(p) : dirs.has(rel);
    },
    getDirectories: (p) => {
      const rel = relOf(p);
      if (rel === undefined) return ts.sys.getDirectories(p);
      const names = new Set(dirs.get(rel));
      if (ts.sys.directoryExists(join(p, "node_modules"))) names.add("node_modules");
      return [...names].sort(byCodeUnit);
    },
    realpath: (p) => p,
  };
}
