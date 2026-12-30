import { isAbsolute, relative, sep } from "node:path";
import { leaseStore } from "../access/graph-store/stores.ts";
import {
  listWorktreeIndexes,
  readState,
  removeWorktreeIndex,
  repoHash,
  touchIndexDir,
  worktreeLocation,
} from "../access/index-access.ts";
import {
  type WorktreeList,
  isCheckedOut,
  isRootOf,
  listWorktrees,
  readCheckout,
  realPathOf,
} from "../access/repository/worktrees.ts";
import { WorktreeError } from "../contracts/errors.ts";
import type { Config } from "../utilities/config.ts";
import { type Logger, logEvent } from "../utilities/logger.ts";

// Which root a tool call examines: the configured one, or a registered worktree of the same repo with its own
// index under $CODEGRAPH_HOME/worktrees. Also how long those indexes and their open stores are kept.

export const MAX_WORKTREE_INDEXES = 20;
/** An index used this recently is never removed to stay under the cap. */
export const RECENT_USE_MS = 60 * 60 * 1000;

async function invalid(reason: string, list: WorktreeList | undefined): Promise<WorktreeError> {
  const commonDir = list?.commonDir as string;
  const checked = await Promise.all(
    (list?.roots ?? [])
      .filter((r) => r.exists)
      .map(async (r) => (isRootOf(await readCheckout(r.path), r.path, commonDir) ? [JSON.stringify(r.path)] : [])),
  );
  const valid = checked.flat();
  const roots = valid.length > 0 ? `\nValid roots:\n  ${valid.join("\n  ")}` : "";
  return new WorktreeError(`Invalid worktree: ${reason}${roots}`);
}

/** The root a call examines and what was read about the repo to choose it. Nothing outlives the call. */
export type Selection = {
  target: Config;
  /** The configured repo's worktree list, read at most once per call. */
  list: () => Promise<WorktreeList | undefined>;
  /** Branch of `target`, when choosing it already read it (a worktree other than the configured root). */
  branch?: string | null;
};

/**
 * The root to examine for the `worktree` argument: the configured one when absent or naming the configured
 * root, else the worktree. Throws WorktreeError; it never falls back to the configured root.
 */
export async function selectRoot(config: Config, worktree: string | undefined): Promise<Selection> {
  let read: Promise<WorktreeList | undefined> | undefined;
  const look = () => {
    read ??= listWorktrees(config.directory);
    return read;
  };
  const configured = { target: config, list: look };
  if (worktree === undefined) return configured;
  // Only an absolute path is resolved; "" never equals a root.
  const real = isAbsolute(worktree) && !worktree.includes("\0") ? realPathOf(worktree) : "";
  if (real === realPathOf(config.directory)) return configured;

  const [list, checkout] = await Promise.all([look(), real ? readCheckout(real) : undefined]);
  if (!list) throw await invalid("the configured root is not a git repository", list);
  if (list.toplevel !== undefined && list.toplevel !== config.directory) {
    throw await invalid(
      "this server is configured on a subfolder of its repo, so only that folder can be examined",
      undefined,
    );
  }
  const listed = list.roots.some((r) => r.exists && r.path === real);
  if (!listed || !isRootOf(checkout, real, list.commonDir)) {
    throw await invalid(
      `${JSON.stringify(worktree)} is not the absolute path of a registered worktree of this repo`,
      list,
    );
  }
  const at = worktreeLocation(config.homeDir, list.commonDir, config.repoId, real);
  const target: Config = {
    ...config,
    directory: real,
    indexDir: at.indexDir,
    lockBase: at.lockBase,
    ...(config.store ? { store: { ...config.store, dir: at.storeDir } } : {}),
  };
  return { target, list: look, branch: checkout?.branch ?? null };
}

/**
 * Removes indexes of unregistered worktrees, then the least recently used beyond the cap. `look` is the call's
 * list; each removal is checked again against a fresh read under the locks.
 */
async function cleanUp(config: Config, look: Selection["list"]): Promise<void> {
  const list = await look();
  if (!list?.complete) return;
  const { repoDir } = worktreeLocation(config.homeDir, list.commonDir, config.repoId, config.directory);
  const registered = (l: WorktreeList) => new Set(l.roots.map((r) => repoHash(r.path)));
  const keep = registered(list);
  for (const { key } of listWorktreeIndexes(repoDir)) {
    if (keep.has(key)) continue;
    await removeWorktreeIndex(repoDir, key, async () => {
      const now = await listWorktrees(config.directory);
      return now?.complete === true && !registered(now).has(key);
    });
  }

  let excess = listWorktreeIndexes(repoDir).length - MAX_WORKTREE_INDEXES;
  for (const { key } of listWorktreeIndexes(repoDir)) {
    if (excess <= 0) break;
    const removed = await removeWorktreeIndex(repoDir, key, async () => {
      const now = listWorktreeIndexes(repoDir);
      const entry = now.find((e) => e.key === key);
      return now.length > MAX_WORKTREE_INDEXES && !!entry && Date.now() - entry.mtimeMs > RECENT_USE_MS;
    });
    if (removed) excess--;
  }
}

/** Whether `error` says that a file or folder of `root` is not where it was. */
function isMissingUnder(root: string, error: unknown): boolean {
  const { code, path } = Object(error) as NodeJS.ErrnoException;
  if ((code !== "ENOENT" && code !== "ENOTDIR") || typeof path !== "string" || !isAbsolute(path)) return false;
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Runs `fn` on a worktree and checks it is still there afterwards: when it was removed during the call,
 * whatever `fn` returned or threw (a partial answer, a raw file error) is replaced by a WorktreeError.
 * So is a raw error about a file of the worktree that changed under the call.
 */
async function whileCheckedOut<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const assertKept = () => {
    if (!isCheckedOut(root)) {
      throw new WorktreeError("Invalid worktree: it was removed while being examined", "worktree-removed");
    }
  };
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    assertKept();
    if (isMissingUnder(root, error)) {
      throw new WorktreeError("the worktree changed while being examined; retry", "worktree-changed");
    }
    throw error;
  }
  assertKept();
  return result;
}

/**
 * Runs the whole tool call on `target` (from selectRoot): marks a worktree index as used, keeps its store open
 * until the call ends and, when `worktree` was passed, cleans up afterwards. A cleanup failure is only logged.
 */
export async function useRoot<T>(
  config: Config,
  { target, list }: Selection,
  passed: boolean,
  logger: Logger,
  fn: () => Promise<T>,
): Promise<T> {
  const other = target !== config;
  if (other) touchIndexDir(target);
  const checked = other ? () => whileCheckedOut(target.directory, fn) : fn;
  try {
    return other && target.store ? await leaseStore(target.store, checked) : await checked();
  } finally {
    if (passed) {
      await cleanUp(config, list).catch((error) => {
        logEvent(logger, "warn", "worktree.cleanup", { errorClass: Object(error).constructor.name });
      });
    }
  }
}

export type RootFacts = {
  root: string;
  branch: string | null;
  commit: string | null;
  dirty: boolean | null;
  /** Other registered worktrees; null when the list could not be read completely. */
  otherWorktrees: number | null;
  /** The configured root is a subfolder of its repo, so no other worktree can be examined. */
  subfolder: boolean;
};

/** What was examined: the root, its branch and the commit and dirtiness of its index. Never throws. */
export async function describeRoot(config: Config, selection: Selection): Promise<RootFacts> {
  const { target } = selection;
  const state = readState(target);
  let others: number | null = 0;
  let subfolder = false;
  let branch = selection.branch;
  try {
    const list = await selection.list();
    if (list) {
      const own = target === config ? (list.toplevel ?? config.directory) : target.directory;
      subfolder = target === config && own !== config.directory;
      others = list.complete ? list.roots.filter((r) => r.exists && r.path !== own).length : null;
      if (branch === undefined) branch = list.branch;
    }
  } catch {
    others = null;
    if (branch === undefined) branch = (await readCheckout(target.directory))?.branch;
  }
  return {
    root: target.directory,
    branch: branch ?? null,
    commit: state?.head ?? null,
    dirty: state?.dirty ?? null,
    otherWorktrees: others,
    subfolder,
  };
}
