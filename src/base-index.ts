import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { byCodeUnit } from "./compare.ts";
import { type Config, repoHash } from "./config.ts";
import { BaseError } from "./contracts/errors.ts";
import type { BuiltinGraph } from "./contracts/graph.ts";
import type { IndexFs, Skipped, SourceFile } from "./contracts/repository.ts";
import { withLock, writeFileAtomic } from "./fsutil.ts";
import { type TreeEntry, gitBlobSha, listTree, readBlobs } from "./git.ts";
import { type Logger, NOOP_LOGGER, logEvent } from "./logger.ts";
import { GENERATOR, type IndexInput, buildIndexFrom, prepareIndex } from "./ts-indexer.ts";
import { MAX_FILE_BYTES, classifyPath, looksMinifiedBuffer, walkSources } from "./walk.ts";

// The base side of diff_vs_base: the same builtin index, but built from git objects (ls-tree and
// cat-file only) instead of the work tree, so nothing is checked out, no smudge/clean filter,
// hook or fsmonitor can run, and untracked or modified files cannot leak in. Results are cached
// per merge-base commit under the index directory.

/** Same sniff window as walk.ts looksMinified. */
const SNIFF_BYTES = 64 * 1024;
/** Upper bound for one lazily read non-source blob (package.json, tsconfig.json, ...). */
const LAZY_BLOB_BYTES = 32 * 1024 * 1024;
/** Upper bound for the source blobs read in the first batch. */
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Upper bound for one cat-file batch of source blobs. */
const CHUNK_BYTES = 64 * 1024 * 1024;
const DEFAULT_KEEP = 3;

function isFileBlob(e: TreeEntry): boolean {
  return e.type === "blob" && (e.mode === "100644" || e.mode === "100755");
}

const byRel = (a: { rel: string }, b: { rel: string }): number => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);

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

/** Source files among `blobs`, with the same rules and order as walkSources (rel code-unit order). */
function selectSources(
  root: string,
  blobs: Iterable<TreeEntry>,
  read: (sha: string) => Buffer | undefined,
): { files: SourceFile[]; skipped: Skipped[] } {
  const files: SourceFile[] = [];
  const skipped: Skipped[] = [];
  for (const e of blobs) {
    const cls = classifyPath(e.path);
    if (cls === "not-source" || cls === "excluded-dir") continue;
    if (cls !== "ok") {
      skipped.push({ rel: e.path, reason: cls });
      continue;
    }
    if (e.size > MAX_FILE_BYTES) {
      skipped.push({ rel: e.path, reason: "too-large" });
      continue;
    }
    const buf = read(e.sha);
    if (!buf) skipped.push({ rel: e.path, reason: "unreadable" });
    else if (looksMinifiedBuffer(buf.subarray(0, SNIFF_BYTES))) skipped.push({ rel: e.path, reason: "minified" });
    else files.push({ rel: e.path, abs: join(root, e.path), size: e.size, mtimeMs: 0 });
  }
  return { files: files.sort(byRel), skipped: skipped.sort(byRel) };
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
 * only; everything else falls through to disk. Blob text is decoded once, like ts.sys.readFile.
 */
function treeFs(root: string, blobs: Map<string, TreeEntry>, read: (sha: string) => Buffer | undefined): IndexFs {
  const dirs = directoryIndex(blobs.keys());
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
    const blob = blobs.get(rel);
    if (!blob) return undefined;
    if (!decoded.has(rel)) {
      const buf = read(blob.sha);
      decoded.set(rel, buf && decode(buf));
    }
    return decoded.get(rel);
  };
  return {
    fileExists: (p) => {
      const rel = relOf(p);
      return rel === undefined ? ts.sys.fileExists(p) : blobs.has(rel);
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

/**
 * Indexer input for the tree `entries` (as listed relative to `root`). Source files are chosen
 * with the same rules and order as walkSources; `read` returns the raw bytes of a blob. The fs
 * overlay serves everything inside `root` (except node_modules) from the tree only, so files on
 * disk that the commit does not contain are invisible; paths outside `root` and node_modules
 * directories come from disk.
 */
export function treeInput(root: string, entries: TreeEntry[], read: (sha: string) => Buffer | undefined): IndexInput {
  const blobs = new Map<string, TreeEntry>();
  for (const e of entries) if (isFileBlob(e)) blobs.set(e.path, e); // no symlinks, gitlinks, trees
  return { ...selectSources(root, blobs.values(), read), fs: treeFs(root, blobs, read) };
}

/** Cache file of the base index of commit `sha` (hex object id). The generator name has no "/". */
export function baseIndexPathFor(c: Pick<Config, "directory" | "indexDir">, sha: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error("base sha must be a full hex commit id");
  return join(c.indexDir, `${repoHash(c.directory)}.base-${sha}.${GENERATOR.replace(/\//g, "-")}.json`);
}

function readCache(config: Config, path: string): BuiltinGraph | undefined {
  try {
    const g = JSON.parse(readFileSync(path, "utf-8")) as BuiltinGraph;
    const ok =
      g.generator === GENERATOR &&
      g.repo === config.repoId &&
      g.path === config.directory &&
      Array.isArray(g.nodes) &&
      Array.isArray(g.links);
    return ok ? g : undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_LIMITS = { maxTotal: MAX_TOTAL_BYTES, chunkBytes: CHUNK_BYTES };

/**
 * Contents of the source blobs of `wanted`, read in cat-file batches of at most `chunkBytes`.
 * Fails fast (no per-file fallback) when the total exceeds `maxTotal` or a blob cannot be read.
 */
export function readSourceBlobs(
  directory: string,
  wanted: TreeEntry[],
  limits: { maxTotal: number; chunkBytes: number } = DEFAULT_LIMITS,
): Map<string, Buffer> {
  const total = wanted.reduce((sum, e) => sum + e.size, 0);
  if (total > limits.maxTotal) {
    throw new Error(`the source files of the base commit total ${total} bytes, over the ${limits.maxTotal} byte limit`);
  }
  const loaded = new Map<string, Buffer>();
  let chunk: TreeEntry[] = [];
  let bytes = 0;
  const flush = (): void => {
    for (const [sha, buf] of readBlobs(
      directory,
      chunk.map((e) => e.sha),
      bytes,
    )) {
      loaded.set(sha, buf);
    }
    if (chunk.some((e) => !loaded.has(e.sha))) {
      throw new BaseError("missing-ref", "cannot read the base commit's blobs: its objects are not available locally");
    }
    chunk = [];
    bytes = 0;
  };
  for (const e of wanted) {
    if (chunk.length > 0 && bytes + e.size > limits.chunkBytes) flush();
    chunk.push(e);
    bytes += e.size;
  }
  if (chunk.length > 0) flush();
  return loaded;
}

/**
 * Index of commit `sha` (normally the merge-base), cached on disk. Reads only git objects:
 * ls-tree and cat-file, never the work tree.
 */
export async function ensureBaseIndex(
  config: Config,
  sha: string,
  logger: Logger = NOOP_LOGGER,
  touch: (path: string, when: Date) => void = (p, when) => utimesSync(p, when, when),
): Promise<{ graph: BuiltinGraph; cached: boolean; ms: number }> {
  const t0 = Date.now();
  const path = baseIndexPathFor(config, sha);
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });
  return withLock(join(config.indexDir, `${repoHash(config.directory)}.base.lock`), async () => {
    const hit = readCache(config, path);
    if (hit) {
      const now = new Date();
      try {
        touch(path, now); // keeps it among the newest for gcBaseIndexes
      } catch {
        // read-only index dir: the cache entry is still valid
      }
      logEvent(logger, "debug", "base.cache.hit", { sha });
      return { graph: hit, cached: true, ms: Date.now() - t0 };
    }
    const entries = listTree(config.directory, sha);
    if (!entries) {
      throw new BaseError(
        "missing-ref",
        `cannot list the tree of commit ${sha}: the commit's objects are not available locally (partial or shallow clone?)`,
      );
    }

    const wanted = entries.filter((e) => isFileBlob(e) && classifyPath(e.path) === "ok" && e.size <= MAX_FILE_BYTES);
    const loaded = readSourceBlobs(config.directory, wanted);
    const read = (blobSha: string): Buffer | undefined =>
      loaded.get(blobSha) ?? readBlobs(config.directory, [blobSha], LAZY_BLOB_BYTES).get(blobSha);

    const input = treeInput(config.directory, entries, read);
    await prepareIndex(input);
    const graph = buildIndexFrom(config.directory, config.repoId, input);
    writeFileAtomic(path, JSON.stringify(graph));
    gcBaseIndexes(config, DEFAULT_KEEP);
    const ms = Date.now() - t0;
    logEvent(logger, "info", "index.build", {
      base: true,
      sha,
      files: graph.stats.files,
      entities: graph.stats.entities,
      ms,
      rssMB: Math.round(process.memoryUsage.rss() / (1024 * 1024)),
    });
    return { graph, cached: false, ms };
  });
}

/** Deletes all but the `keep` most recently used base indexes of this repo; returns the removed paths. */
export function gcBaseIndexes(config: Config, keep = DEFAULT_KEEP): string[] {
  const prefix = `${repoHash(config.directory)}.base-`;
  let names: string[];
  try {
    names = readdirSync(config.indexDir).filter((n) => n.startsWith(prefix) && n.endsWith(".json"));
  } catch {
    return []; // no index directory yet
  }
  const aged = names.map((n) => ({
    path: join(config.indexDir, n),
    mtime: statSync(join(config.indexDir, n)).mtimeMs,
  }));
  aged.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  const removed = aged.slice(keep).map((a) => a.path);
  for (const p of removed) rmSync(p, { force: true });
  return removed.sort(byCodeUnit);
}

/**
 * True when the indexable work tree differs from commit `headSha`: a source file that is
 * untracked, modified (blob hash vs HEAD), replaced by a symlink, or deleted. Hashes in-process;
 * no git status/diff. Also true when the commit's tree cannot be listed.
 */
export function workTreeDirty(config: Config, headSha: string): boolean {
  const entries = listTree(config.directory, headSha);
  if (!entries) return true;
  const tracked = new Map(entries.map((e) => [e.path, e]));
  const walked = walkSources(config.directory);
  const present = new Set<string>();
  for (const f of walked.files) {
    present.add(f.rel);
    const e = tracked.get(f.rel);
    if (!e || !isFileBlob(e)) return true;
    if (gitBlobSha(readFileSync(f.abs), e.sha.length) !== e.sha) return true;
  }
  for (const s of walked.skipped) present.add(s.rel);
  return entries.some(
    (e) => isFileBlob(e) && classifyPath(e.path) === "ok" && e.size <= MAX_FILE_BYTES && !present.has(e.path),
  );
}
