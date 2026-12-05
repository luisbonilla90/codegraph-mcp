import { ensureBaseIndex, workTreeDirty } from "./base-index.ts";
import { resolveBase } from "./base.ts";
import { type Config, indexPathFor } from "./config.ts";
import { type GraphDiff, diffGraphs } from "./diff.ts";
import { loadGraph } from "./graph.ts";
import { logEvent } from "./logger.ts";
import { impact } from "./queries.ts";
import type { ServerDeps } from "./server.ts";
import { type SyncDeps, defaultSyncDeps, ensureFresh } from "./sync.ts";

// diff_vs_base: compares the work tree's graph with the graph of the merge-base commit (built
// from git objects only) and reports what the change touches. No source code is ever returned.

// Code-unit order; callers compare distinct strings only.
const cmp = (a: string, b: string): number => (a < b ? -1 : 1);
const MAX_TEST_TARGETS = 50;

export type DiffVsBaseResult = {
  base: { ref: string; source: string; refSha: string; sha: string };
  head: { sha: string; dirty: boolean };
  files: GraphDiff["files"];
  entities: GraphDiff["entities"];
  edges: GraphDiff["edges"];
  brokenDependents: GraphDiff["brokenDependents"];
  testsToRun?: string[];
  totals: GraphDiff["totals"];
  truncated: boolean;
  notes: string[];
};

/** Sync dependencies for a tool call: explicit ones, or the defaults sharing the server's store and logger. */
export const syncDeps = (deps: ServerDeps): SyncDeps =>
  deps.sync ?? { ...defaultSyncDeps, store: deps.store, logger: deps.logger };

export async function diffVsBase(
  config: Config,
  args: { base?: string; maxItems?: number },
  deps: ServerDeps,
): Promise<DiffVsBaseResult> {
  if (config.indexer === "binary") {
    throw new Error(
      "diff_vs_base needs the builtin indexer (CODEGRAPH_INDEXER=builtin); the binary indexer is not supported.",
    );
  }
  const t0 = Date.now();
  const base = await resolveBase(config.directory, { base: args.base, envBase: config.baseBranch });
  await ensureFresh(config, { recheck: true }, syncDeps(deps));
  const head = loadGraph(indexPathFor(config));
  const built = await ensureBaseIndex(config, base.sha, deps.logger);
  const diff = diffGraphs(built.graph, head, { maxItems: args.maxItems });
  const dirty = workTreeDirty(config, base.head);

  const notes: string[] = [];
  if (base.sha === base.head) {
    notes.push(
      `HEAD is the merge-base with '${base.ref}' (you are on the base branch or it has not diverged): the diff shows only uncommitted work.`,
    );
  }
  let testsToRun: string[] | undefined;
  let testsCapped = false;
  if (config.store) {
    const changed = [...diff.changedFiles.added, ...diff.changedFiles.modified].sort();
    const targetsCapped = changed.length > MAX_TEST_TARGETS;
    testsCapped = targetsCapped;
    if (targetsCapped) {
      notes.push(
        `testsToRun is computed from the first ${MAX_TEST_TARGETS} of ${changed.length} added or modified files (sorted by path), so it may miss tests (added or modified test files are always included).`,
      );
    }
    // Changed test files are targets themselves (impact never counts a target's own file) and certain:
    // always included, even when the targets are capped.
    const testFiles = new Set<string>();
    for (const n of head.nodes) if (n.type === "File" && n.data?.isTest === true) testFiles.add(n.name as string);
    const changedTests = changed.filter((p) => testFiles.has(p));
    const targets = changed.slice(0, MAX_TEST_TARGETS).map((path) => ({ path }));
    if (targets.length > 0) {
      const r = await impact(await deps.store(config.store), config.repoId, targets, 4);
      testsToRun = [...new Set([...changedTests, ...r.tests])].sort(cmp);
      testsCapped = testsCapped || r.summary.truncated;
    } else {
      testsToRun = [];
    }
    notes.push("testsToRun lists whole test files reaching the changed files; it over-reports.");
  } else {
    notes.push("Graph store disabled (CODEGRAPH_BACKEND=none): testsToRun is not available.");
  }
  if (diff.brokenDependents.total > 0) {
    notes.push(
      "brokenDependents over-reports: an entity moved to another file still counts as removed; only dependents in files unchanged by the branch are listed.",
    );
  }
  if (diff.truncated || testsCapped) {
    notes.push("Some lists are capped (see total/truncated); raise maxItems for more.");
  }

  logEvent(deps.logger, "info", "diff", {
    baseCached: built.cached,
    baseMs: built.ms,
    dirty,
    onBase: base.sha === base.head,
    truncated: diff.truncated || testsCapped,
    ms: Date.now() - t0,
  });
  return {
    base: { ref: base.ref, source: base.source, refSha: base.refSha, sha: base.sha },
    head: { sha: base.head, dirty },
    files: diff.files,
    entities: diff.entities,
    edges: diff.edges,
    brokenDependents: diff.brokenDependents,
    ...(testsToRun ? { testsToRun } : {}),
    totals: diff.totals,
    truncated: diff.truncated || testsCapped,
    notes,
  };
}
