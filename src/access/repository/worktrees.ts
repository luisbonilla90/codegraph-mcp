import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { WorktreeError } from "../../contracts/errors.ts";
import { runGit } from "./git.ts";

// The git worktrees of a repo: the list git registers under <common dir>/worktrees plus the main tree.
// Only rev-parse runs; the list is read from those files.

export type WorktreeList = {
  /** Real path of the repo's common git directory. */
  commonDir: string;
  /** Root of the work tree holding the directory asked about (none for a bare repo). */
  toplevel?: string;
  /** Branch checked out in the directory asked about; null on a detached HEAD or without commits. */
  branch: string | null;
  /** Main tree (first) and registered worktrees; `exists` is false when the folder is gone. */
  roots: { path: string; exists: boolean }[];
  /** False when some registered entry could not be read. */
  complete: boolean;
};

/** Real path of `path`; for a missing one, the real path of its nearest existing parent plus the rest. */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOf(parent), basename(path));
  }
}

export type Checkout = { commonDir: string; toplevel?: string; gitDir?: string; branch: string | null };

const QUERIES = [["--git-common-dir"], ["--show-toplevel"], ["--git-dir"], ["--symbolic-full-name", "HEAD"]];

async function revParse(directory: string, args: string[]): Promise<string | undefined> {
  return (await runGit(directory, ["rev-parse", ...args]))?.replace(/\n$/, "");
}

/**
 * The answers to QUERIES, one git child when it prints exactly one line each. Otherwise (a path holding a
 * newline, a bare repo, no commits) one child per value. Undefined outside git.
 */
async function answers(directory: string): Promise<(string | undefined)[] | undefined> {
  const lines = (await revParse(directory, QUERIES.flat()))?.split("\n");
  if (lines?.length === QUERIES.length) return lines;
  const [first, ...rest] = QUERIES;
  const commonDir = await revParse(directory, first);
  if (commonDir === undefined) return undefined;
  return [commonDir, ...(await Promise.all(rest.map((q) => revParse(directory, q))))];
}

/** What git says about the checkout at `directory`, as real paths; undefined outside git. */
export async function readCheckout(directory: string): Promise<Checkout | undefined> {
  const values = await answers(directory);
  if (!values) return undefined;
  const [commonDir, toplevel, gitDir, ref] = values;
  const real = (path: string) => realPathOf(resolve(directory, path));
  return {
    commonDir: real(commonDir as string),
    ...(toplevel === undefined ? {} : { toplevel: real(toplevel) }),
    ...(gitDir === undefined ? {} : { gitDir: real(gitDir) }),
    branch: ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null,
  };
}

/** Whether `checkout`, read in `root`, is the root of a work tree of the repo at `commonDir`. */
export function isRootOf(checkout: Checkout | undefined, root: string, commonDir: string): boolean {
  return checkout?.commonDir === commonDir && checkout.toplevel === root;
}

/** Whether `root` still holds its .git entry: false once a worktree has been removed. No git child. */
export const isCheckedOut = (root: string): boolean => existsSync(join(root, ".git"));

const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const insideRepo = (directory: string): boolean =>
  existsSync(join(directory, ".git")) || (dirname(directory) !== directory && insideRepo(dirname(directory)));

const unreadable = () => new WorktreeError("Invalid worktree: cannot read the repo's worktree list");

function entryNames(directory: string): string[] {
  try {
    return readdirSync(directory).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unreadable();
  }
}

/**
 * The worktrees of the repo holding `directory`; undefined outside git. Throws WorktreeError when the list
 * cannot be read (also when there is a repo that git refuses to open).
 */
export async function listWorktrees(directory: string): Promise<WorktreeList | undefined> {
  const own = await readCheckout(directory);
  if (!own) {
    if (insideRepo(directory)) throw unreadable();
    return undefined;
  }
  const { commonDir, toplevel, gitDir, branch } = own;
  const roots: WorktreeList["roots"] = [];

  // The main tree: the directory itself when it uses the common dir, else the parent of a `.git` common dir.
  if (toplevel && gitDir === commonDir) {
    roots.push({ path: toplevel, exists: true });
  } else if (basename(commonDir) === ".git") {
    const parent = dirname(commonDir);
    if (isRootOf(await readCheckout(parent), parent, commonDir)) roots.push({ path: parent, exists: true });
  }

  let complete = true;
  const registry = join(commonDir, "worktrees");
  for (const name of entryNames(registry)) {
    try {
      // The content is the path of the worktree's .git file, possibly relative to this entry.
      const gitFile = readFileSync(join(registry, name, "gitdir"), "utf-8").replace(/[\r\n]+$/, "");
      const path = realPathOf(dirname(resolve(registry, name, gitFile)));
      roots.push({ path, exists: isDirectory(path) });
    } catch {
      complete = false;
    }
  }
  return { commonDir, ...(toplevel ? { toplevel } : {}), branch, roots, complete };
}
