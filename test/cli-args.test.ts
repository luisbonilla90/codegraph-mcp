import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { USAGE, parseCli } from "../src/clients/cli-args.ts";
import { UsageError } from "../src/contracts/errors.ts";

const HOME = "/home/tester";

describe("parseCli", () => {
  test("server mode", () => {
    const cli = parseCli(["/repo"], {}, HOME);
    assert.equal(cli.mode, "server");
    assert.equal(cli.config.directory, "/repo");
  });

  test("index-only with explicit output", () => {
    const cli = parseCli(["--index-only", "/repo", "~/out.json"], {}, HOME);
    assert.deepEqual([cli.mode, cli.mode === "index-only" && cli.output], ["index-only", "/home/tester/out.json"]);
  });

  test("index-only without output leaves it to the indexer", () => {
    const cli = parseCli(["--index-only", "/repo"], { CODEGRAPH_HOME: "/cg" }, HOME);
    assert.equal(cli.mode, "index-only");
    assert.equal("output" in cli, false);
  });

  for (const argv of [[], ["a", "b"], ["--index-only"], ["--index-only", "a", "b", "c"], ["--help"]]) {
    test(`usage error for ${JSON.stringify(argv)}`, () => {
      assert.throws(
        () => parseCli(argv, {}, HOME),
        (e: unknown) => e instanceof UsageError && e.message === USAGE,
      );
    });
  }

  test("usage text", () => {
    assert.equal(
      USAGE,
      "Usage: codegraph-mcp <directory>\n       codegraph-mcp --index-only <directory> [<output.json>]\n       codegraph-mcp --sync <directory>",
    );
  });

  test("--sync parsing", () => {
    assert.equal(parseCli(["--sync", "/r"], {}, HOME).mode, "sync");
    assert.throws(() => parseCli(["--sync"], {}, HOME), UsageError);
  });
});
