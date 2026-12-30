import { BaseError } from "../../contracts/errors.ts";
import { gitMergeBase, runGit } from "./git.ts";

// Base-branch resolution for diff_vs_base: which commit is the work compared against. Only
// rev-parse and merge-base run (read-only plumbing, no work-tree access).

export type ResolvedBase = {
  /** The ref name that was resolved. */
  ref: string;
  source: "arg" | "env" | "origin-head" | "default";
  /** Commit the ref points at. */
  refSha: string;
  /** Merge-base of HEAD and the ref: the commit the diff is taken against. */
  sha: string;
  head: string;
  /** Automatically picked candidates left out for sharing no history with HEAD; absent when none was. */
  skipped?: string[];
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

type Candidate = Pick<ResolvedBase, "ref" | "source" | "refSha">;

/** The one ref asked for; an explicit ref that does not exist is an error, never a fall-through. */
async function explicitCandidate(directory: string, ref: string, source: "arg" | "env"): Promise<Candidate> {
  if (!validRef(ref)) throw new BaseError("invalid-ref", "base ref is not a valid git ref name");
  const refSha = await commitOf(directory, ref);
  if (!refSha) throw new BaseError("missing-ref", `base ref '${ref}' does not exist or is not a commit`);
  return { ref, source, refSha };
}

/** origin/HEAD, then the default names: those that exist, in order and once per name. */
async function* automaticCandidates(directory: string): AsyncGenerator<Candidate> {
  const originHead = (await runGit(directory, ["rev-parse", "--abbrev-ref", "origin/HEAD"]))?.trim();
  const originSha = originHead ? await commitOf(directory, originHead) : undefined;
  const found = originHead && originSha ? originHead : undefined;
  if (found) yield { ref: found, source: "origin-head", refSha: originSha as string };
  for (const ref of DEFAULT_REFS) {
    if (ref === found) continue;
    const refSha = await commitOf(directory, ref);
    if (refSha) yield { ref, source: "default", refSha };
  }
}

async function isShallow(directory: string): Promise<boolean> {
  return (await runGit(directory, ["rev-parse", "--is-shallow-repository"]))?.trim() === "true";
}

function noCommonHistory(tried: string[], shallow: boolean): BaseError {
  const names = tried.map((ref) => `'${ref}'`).join(", ");
  if (tried.length > 1) {
    return new BaseError(
      "no-merge-base",
      `HEAD shares no history with any base tried: ${names}; pass base or set CODEGRAPH_BASE_BRANCH`,
    );
  }
  return new BaseError(
    "no-merge-base",
    `HEAD and ${names} share no history${shallow ? " (shallow clone: fetch more history, e.g. git fetch --unshallow)" : ""}`,
  );
}

/**
 * Picks the base ref (explicit arg, then CODEGRAPH_BASE_BRANCH, then origin/HEAD, then the usual
 * default branch names, local before origin/) and its merge-base with HEAD. An explicit ref is the only
 * one tried. An automatic one without a merge-base is skipped for the next, except in a shallow clone,
 * where the missing history could be the right one.
 */
export async function resolveBase(directory: string, o: { base?: string; envBase?: string }): Promise<ResolvedBase> {
  const head = (await runGit(directory, ["rev-parse", "--verify", "--quiet", "HEAD"]))?.trim();
  if (!head) throw new BaseError("not-a-repo", `${directory} is not a git work tree with at least one commit`);

  const explicit = o.base || o.envBase;
  const candidates = explicit
    ? [await explicitCandidate(directory, explicit, o.base ? "arg" : "env")]
    : automaticCandidates(directory);
  const skipped: string[] = [];
  const unrelated = new Set<string>();
  for await (const candidate of candidates) {
    if (!unrelated.has(candidate.refSha)) {
      const sha = await gitMergeBase(directory, head, candidate.refSha);
      if (sha === undefined) {
        throw new BaseError(
          "git-failed",
          `git failed while looking for the merge-base of HEAD and '${candidate.ref}'; retry`,
        );
      }
      if (sha) return { ...candidate, sha, head, ...(skipped.length > 0 ? { skipped } : {}) };
      unrelated.add(candidate.refSha);
      if (skipped.length === 0 && (await isShallow(directory))) throw noCommonHistory([candidate.ref], true);
    }
    skipped.push(candidate.ref);
  }
  if (skipped.length > 0) throw noCommonHistory(skipped, false);
  throw new BaseError(
    "missing-ref",
    `no base branch found (tried origin/HEAD, ${DEFAULT_REFS.join(", ")}); pass base or set CODEGRAPH_BASE_BRANCH`,
  );
}
