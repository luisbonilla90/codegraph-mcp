import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BaseError } from "../../contracts/errors.ts";
import type { CommitSources, Skipped, SourceFile } from "../../contracts/repository.ts";
import type { Config } from "../../utilities/config.ts";
import { type TreeEntry, gitBlobSha, listTree, readBlobs } from "./git.ts";
import { MAX_FILE_BYTES, SNIFF_BYTES, classifyPath, looksMinifiedBuffer, walkSources } from "./walk.ts";

// Repository access over git objects: which files a commit holds and their bytes (ls-tree and
// cat-file only), and whether the work tree differs from a commit.

/** Upper bound for one lazily read non-source blob (package.json, tsconfig.json, ...). */
const LAZY_BLOB_BYTES = 32 * 1024 * 1024;
/** Upper bound for the source blobs read in the first batch. */
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Upper bound for one cat-file batch of source blobs. */
const CHUNK_BYTES = 64 * 1024 * 1024;

function isFileBlob(e: TreeEntry): boolean {
  return e.type === "blob" && (e.mode === "100644" || e.mode === "100755");
}

const byRel = (a: { rel: string }, b: { rel: string }): number => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);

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
 * Sources of the tree `entries` (as listed relative to `root`). Source files are chosen with the
 * same rules and order as walkSources; `read` returns the raw bytes of a blob by sha.
 */
export function commitSources(
  root: string,
  entries: TreeEntry[],
  read: (sha: string) => Buffer | undefined,
): CommitSources {
  const blobs = new Map<string, TreeEntry>();
  for (const e of entries) if (isFileBlob(e)) blobs.set(e.path, e); // no symlinks, gitlinks, trees
  return {
    ...selectSources(root, blobs.values(), read),
    paths: new Set(blobs.keys()),
    read: (path) => {
      const blob = blobs.get(path);
      return blob && read(blob.sha);
    },
  };
}

/** Sources of commit `sha` of the repo at `directory`. Reads only git objects, never the work tree. */
export function readCommit(directory: string, sha: string): CommitSources {
  const entries = listTree(directory, sha);
  if (!entries) {
    throw new BaseError(
      "missing-ref",
      `cannot list the tree of commit ${sha}: the commit's objects are not available locally (partial or shallow clone?)`,
    );
  }

  const wanted = entries.filter((e) => isFileBlob(e) && classifyPath(e.path) === "ok" && e.size <= MAX_FILE_BYTES);
  const loaded = readSourceBlobs(directory, wanted);
  const read = (blobSha: string): Buffer | undefined =>
    loaded.get(blobSha) ?? readBlobs(directory, [blobSha], LAZY_BLOB_BYTES).get(blobSha);

  return commitSources(directory, entries, read);
}

/**
 * Paths added, removed or changed (content or mode) between two tree listings: files, symlinks and
 * submodules alike, each once. No file is read.
 */
export function changedPaths(base: TreeEntry[], head: TreeEntry[]): string[] {
  const key = (e: TreeEntry) => `${e.mode} ${e.sha}`;
  const before = new Map(base.map((e) => [e.path, key(e)]));
  const changed: string[] = [];
  for (const e of head) {
    if (before.get(e.path) !== key(e)) changed.push(e.path);
    before.delete(e.path);
  }
  return [...changed, ...before.keys()];
}

function holdsBlob(path: string, sha: string): boolean {
  try {
    return gitBlobSha(readFileSync(path), sha.length) === sha;
  } catch {
    return false;
  }
}

/**
 * True when the indexable work tree differs from commit `headSha`: a source file that is
 * untracked, modified (blob hash vs HEAD), replaced by a symlink, or deleted. Hashes in-process;
 * no git status/diff. Also true when the commit's tree cannot be listed or a file cannot be read.
 */
export function workTreeDirty(
  config: Config,
  headSha: string,
  entries: TreeEntry[] | undefined = listTree(config.directory, headSha),
): boolean {
  if (!entries) return true;
  const tracked = new Map(entries.map((e) => [e.path, e]));
  const walked = walkSources(config.directory);
  const present = new Set<string>();
  for (const f of walked.files) {
    present.add(f.rel);
    const e = tracked.get(f.rel);
    if (!e || !isFileBlob(e)) return true;
    if (!holdsBlob(f.abs, e.sha)) return true;
  }
  for (const s of walked.skipped) present.add(s.rel);
  return entries.some(
    (e) => isFileBlob(e) && classifyPath(e.path) === "ok" && e.size <= MAX_FILE_BYTES && !present.has(e.path),
  );
}
