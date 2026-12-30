// The domain errors, shared by every layer, and the codes their log events carry.

/** Every `code` a tool's `error` and `guard.reject` log events can carry. */
export const ERROR_CODES = [
  "file-not-found",
  "not-indexed",
  "entity-not-found",
  "not-a-repo",
  "invalid-ref",
  "missing-ref",
  "no-merge-base",
  "git-failed",
  "invalid-worktree",
  "worktree-removed",
  "worktree-changed",
  "invalid-args",
  "no-store",
  "index-missing",
  "index-malformed",
  "not-a-directory",
  "guard",
  "parse",
  "timeout",
  "engine",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** The code of an error; "internal" when it has none of ours (a Node `ENOENT` is not one). */
export function codeOf(error: unknown): ErrorCode {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return ERROR_CODES.find((c) => c === code) ?? "internal";
}

/** Adds a code to an error, keeping its class and message. */
export function withCode<E>(code: ErrorCode, error: E): E {
  return error instanceof Error ? Object.assign(error, { code }) : error;
}

export class BaseError extends Error {
  readonly code: "not-a-repo" | "invalid-ref" | "missing-ref" | "no-merge-base" | "git-failed";
  constructor(code: BaseError["code"], message: string) {
    super(message);
    this.name = "BaseError";
    this.code = code;
  }
}

type LookupCode = "file-not-found" | "not-indexed" | "entity-not-found";

/** A lookup that found nothing. `missingPath` is set when the path asked about has no file node. */
class LookupError extends Error {
  readonly code: LookupCode;
  readonly missingPath?: string;
  constructor(message: string, code: LookupCode = "file-not-found", missingPath?: string) {
    super(message);
    this.code = code;
    this.missingPath = missingPath;
  }
}

/** A lookup that found nothing; reported to the client as a tool error without the "Error: " prefix. */
export class NotFoundError extends LookupError {}

export class QueryError extends LookupError {}

export class UnsafeQueryError extends Error {
  readonly code = "guard";
}

export class UsageError extends Error {}

/** A `worktree` argument that cannot be examined. Its message holds paths: log only the class. */
export class WorktreeError extends Error {
  readonly code: "invalid-worktree" | "worktree-removed" | "worktree-changed";
  constructor(message: string, code: WorktreeError["code"] = "invalid-worktree") {
    super(message);
    this.code = code;
  }
}
