// The error contract: what callers can rely on for each domain error.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BaseError, NotFoundError, QueryError, UnsafeQueryError, UsageError } from "../src/contracts/errors.ts";

describe("domain errors", () => {
  // Only BaseError sets `name`; the others inherit "Error".
  const cases: [string, Error, string][] = [
    ["BaseError", new BaseError("missing-ref", "boom"), "BaseError"],
    ["NotFoundError", new NotFoundError("boom"), "Error"],
    ["QueryError", new QueryError("boom"), "Error"],
    ["UnsafeQueryError", new UnsafeQueryError("boom"), "Error"],
    ["UsageError", new UsageError("boom"), "Error"],
  ];
  for (const [className, error, name] of cases) {
    test(className, () => {
      assert.ok(error instanceof Error);
      assert.equal(error.constructor.name, className);
      assert.equal(error.name, name);
      assert.equal(error.message, "boom");
    });
  }

  test("BaseError carries its code", () => {
    assert.equal(new BaseError("no-merge-base", "boom").code, "no-merge-base");
  });
});
