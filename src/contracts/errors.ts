// The domain errors, shared by every layer.

export class BaseError extends Error {
  readonly code: "not-a-repo" | "invalid-ref" | "missing-ref" | "no-merge-base";
  constructor(code: BaseError["code"], message: string) {
    super(message);
    this.name = "BaseError";
    this.code = code;
  }
}

/** A lookup that found nothing; reported to the client as a tool error without the "Error: " prefix. */
export class NotFoundError extends Error {}

export class QueryError extends Error {}

export class UnsafeQueryError extends Error {}

export class UsageError extends Error {}

/** A `worktree` argument that cannot be examined. Its message holds paths: log only the class. */
export class WorktreeError extends Error {}
