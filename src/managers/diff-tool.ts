import { indexPathFor, loadGraph } from "../access/index-access.ts";
import { resolveBase } from "../access/repository/base.ts";
import { listTree } from "../access/repository/git.ts";
import { changedPaths, workTreeDirty } from "../access/repository/repository-access.ts";
import type { Graph } from "../contracts/graph.ts";
import { TEST_CAP, impact } from "../engines/analysis/queries.ts";
import { type GraphDiff, diffGraphs } from "../engines/diff.ts";
import { byCodeUnit } from "../utilities/compare.ts";
import type { Config } from "../utilities/config.ts";
import { logEvent } from "../utilities/logger.ts";
import { ensureBaseIndex } from "./base-index.ts";
import { type ServerDeps, ensureFresh, syncDeps } from "./sync.ts";

// diff_vs_base: compares the work tree's graph with the graph of the merge-base commit (built
// from git objects only) and reports what the change touches. No source code is ever returned.

const MAX_TEST_TARGETS = 50;

export type DiffVsBaseResult = {
  base: { ref: string; source: string; refSha: string; sha: string; skipped?: string[] };
  head: { sha: string; dirty: boolean };
  /** `outsideGraph`: files with committed changes that neither graph holds; absent if the trees cannot be listed. */
  files: GraphDiff["files"] & { outsideGraph?: number };
  entities: GraphDiff["entities"];
  edges: GraphDiff["edges"];
  brokenDependents: GraphDiff["brokenDependents"];
  testsToRun?: string[];
  testsTotal?: number;
  testsTruncated?: boolean;
  totals: GraphDiff["totals"];
  truncated: boolean;
  notes: string[];
};

/** Files changed from commit `baseSha` to HEAD (tree `headTree`) that are a File node in neither graph. */
function countOutsideGraph(
  directory: string,
  { sha: baseSha, head }: { sha: string; head: string },
  headTree: ReturnType<typeof listTree>,
  graphs: Graph[],
): number | undefined {
  if (baseSha === head) return 0;
  const baseTree = listTree(directory, baseSha);
  if (!baseTree || !headTree) return undefined;
  const covered = new Set(graphs.flatMap((g) => g.nodes.filter((n) => n.type === "File").map((n) => n.name)));
  return changedPaths(baseTree, headTree).filter((path) => !covered.has(path)).length;
}

export async function diffVsBase(
  config: Config,
  args: { base?: string; maxItems?: number },
  deps: ServerDeps,
): Promise<DiffVsBaseResult> {
  const t0 = Date.now();
  const base = await resolveBase(config.directory, { base: args.base, envBase: config.baseBranch });
  await ensureFresh(config, { recheck: true }, syncDeps(deps));
  const head = loadGraph(indexPathFor(config));
  const built = await ensureBaseIndex(config, base.sha, deps.logger);
  const diff = diffGraphs(built.graph, head, { maxItems: args.maxItems });
  const headTree = listTree(config.directory, base.head);
  const dirty = workTreeDirty(config, base.head, headTree);
  const outsideGraph = countOutsideGraph(config.directory, base, headTree, [built.graph, head]);

  const notes: string[] = [];
  if (base.skipped) {
    const skipped = base.skipped.map((ref) => `'${ref}'`).join(", ");
    notes.push(
      `Compared with '${base.ref}': HEAD shares no history with ${skipped} (skipped). Pass base or set CODEGRAPH_BASE_BRANCH to compare with another.`,
    );
  }
  if (base.sha === base.head) {
    notes.push(
      `HEAD is the merge-base with '${base.ref}' (you are on the base branch or it has not diverged): the diff shows only uncommitted work.`,
    );
  }
  if (outsideGraph === undefined) {
    notes.push("files.outsideGraph is not available: the committed trees cannot be listed.");
  } else if (outsideGraph > 0) {
    notes.push(
      `files.outsideGraph: ${outsideGraph} file(s) with committed changes are not in the graph, so nothing here analyses them; uncommitted changes to such files are not counted.`,
    );
  }
  let tests: { testsToRun: string[]; testsTotal: number; testsTruncated: boolean } | undefined;
  if (config.store) {
    const changed = [...diff.changedFiles.added, ...diff.changedFiles.modified].sort(byCodeUnit);
    const targetsCapped = changed.length > MAX_TEST_TARGETS;
    if (targetsCapped) {
      notes.push(
        `testsToRun is computed from the first ${MAX_TEST_TARGETS} of ${changed.length} added or modified files (sorted by path), so it may miss tests (added or modified test files are always included).`,
      );
    }
    // Changed test files are targets themselves (impact never counts a target's own file) and certain:
    // always included, even when the targets are capped.
    const testFiles = new Set<string>();
    for (const n of head.nodes)
      if (n.type === "File" && (n.data?.testEntry ?? n.data?.isTest) === true) testFiles.add(n.name as string);
    const changedTests = changed.filter((p) => testFiles.has(p));
    const targets = changed.slice(0, MAX_TEST_TARGETS).map((path) => ({ path }));
    // Uncapped here: the cap applies after adding the changed tests, so the total stays exact.
    const reaching =
      targets.length > 0
        ? await impact(await deps.store(config.store), config.repoId, targets, undefined, Number.POSITIVE_INFINITY)
        : undefined;
    const all = [...new Set([...changedTests, ...(reaching?.tests ?? [])])];
    const testsToRun = all.slice(0, Math.max(TEST_CAP, changedTests.length));
    tests = {
      testsToRun,
      testsTotal: all.length,
      testsTruncated: targetsCapped || Boolean(reaching?.testsTruncated) || all.length > testsToRun.length,
    };
    notes.push("testsToRun lists whole test files reaching the changed files; it over-reports.");
  } else {
    notes.push("Graph store disabled (CODEGRAPH_BACKEND=none): testsToRun is not available.");
  }
  if (diff.brokenDependents.total > 0) {
    notes.push(
      "brokenDependents over-reports: an entity moved to another file still counts as removed; only dependents in files unchanged by the branch are listed.",
    );
  }
  const truncated = diff.truncated || Boolean(tests?.testsTruncated);
  if (truncated) {
    notes.push(
      "Some lists are capped (see total/truncated, testsTotal/testsTruncated); raise maxItems for more (it does not change testsToRun).",
    );
  }

  logEvent(deps.logger, "info", "diff", {
    baseCached: built.cached,
    baseMs: built.ms,
    dirty,
    onBase: base.sha === base.head,
    truncated,
    ms: Date.now() - t0,
  });
  return {
    base: {
      ref: base.ref,
      source: base.source,
      refSha: base.refSha,
      sha: base.sha,
      ...(base.skipped ? { skipped: base.skipped } : {}),
    },
    head: { sha: base.head, dirty },
    files: { ...diff.files, ...(outsideGraph === undefined ? {} : { outsideGraph }) },
    entities: diff.entities,
    edges: diff.edges,
    brokenDependents: diff.brokenDependents,
    ...tests,
    totals: diff.totals,
    truncated,
    notes,
  };
}
