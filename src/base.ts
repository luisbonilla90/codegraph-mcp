import { runGit } from "./git.ts";

// Base-branch resolution for diff_vs_base: which commit is the work compared against. Only
// rev-parse and merge-base run (read-only plumbing, no work-tree access).

export class BaseError extends Error {
  readonly code: "not-a-repo" | "invalid-ref" | "missing-ref" | "no-merge-base";
  constructor(code: BaseError["code"], message: string) {
    super(message);
    this.name = "BaseError";
    this.code = code;
  }
}

export type ResolvedBase = {
  /** The ref name that was resolved. */
  ref: string;
  source: "arg" | "env" | "origin-head" | "default";
  /** Commit the ref points at. */
  refSha: string;
  /** Merge-base of HEAD and the ref: the commit the diff is taken against. */
  sha: string;
  head: string;
};

const DEFAULT_REFS = ["main", "origin/main", "master", "origin/master", "develop", "origin/develop"];

function validRef(ref: string): boolean {
  if (ref.length > 200 || ref.startsWith("-")) return false;
  return [...ref].every((ch) => ch.charCodeAt(0) > 0x1f && ch !== "\x7f");
}

async function commitOf(directory: string, ref: string): Promise<string | undefined> {
  const out = await runGit(directory, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return out?.trim() || undefined;
}

/**
 * Picks the base ref (explicit arg, then CODEGRAPH_BASE_BRANCH, then origin/HEAD, then the usual
 * default branch names, local before origin/) and its merge-base with HEAD. An explicit ref that
 * does not exist is an error; it never falls through to the defaults.
 */
export async function resolveBase(directory: string, o: { base?: string; envBase?: string }): Promise<ResolvedBase> {
  const head = (await runGit(directory, ["rev-parse", "--verify", "--quiet", "HEAD"]))?.trim();
  if (!head) throw new BaseError("not-a-repo", `${directory} is not a git work tree with at least one commit`);

  let found: { ref: string; source: ResolvedBase["source"]; refSha: string } | undefined;
  const explicit = o.base
    ? { ref: o.base, source: "arg" as const }
    : o.envBase
      ? { ref: o.envBase, source: "env" as const }
      : undefined;
  if (explicit) {
    if (!validRef(explicit.ref)) throw new BaseError("invalid-ref", "base ref is not a valid git ref name");
    const refSha = await commitOf(directory, explicit.ref);
    if (!refSha) throw new BaseError("missing-ref", `base ref '${explicit.ref}' does not exist or is not a commit`);
    found = { ...explicit, refSha };
  } else {
    const originHead = (await runGit(directory, ["rev-parse", "--abbrev-ref", "origin/HEAD"]))?.trim();
    const refSha = originHead ? await commitOf(directory, originHead) : undefined;
    if (originHead && refSha) found = { ref: originHead, source: "origin-head", refSha };
    for (const ref of DEFAULT_REFS) {
      if (found) break;
      const sha = await commitOf(directory, ref);
      if (sha) found = { ref, source: "default", refSha: sha };
    }
  }
  if (!found) {
    throw new BaseError(
      "missing-ref",
      `no base branch found (tried origin/HEAD, ${DEFAULT_REFS.join(", ")}); pass base or set CODEGRAPH_BASE_BRANCH`,
    );
  }

  const sha = (await runGit(directory, ["merge-base", head, found.refSha]))?.trim();
  if (!sha) {
    const shallow = (await runGit(directory, ["rev-parse", "--is-shallow-repository"]))?.trim() === "true";
    throw new BaseError(
      "no-merge-base",
      `HEAD and '${found.ref}' share no history${shallow ? " (shallow clone: fetch more history, e.g. git fetch --unshallow)" : ""}`,
    );
  }
  return { ...found, sha, head };
}
