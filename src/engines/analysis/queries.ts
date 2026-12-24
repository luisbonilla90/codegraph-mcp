import { QueryError } from "../../contracts/errors.ts";
import type { EntityRow, GraphReader, PossibleCaller, RawQueryPort, Row } from "../../contracts/store.ts";
import { byCodeUnit } from "../../utilities/compare.ts";

// Domain queries behind the MCP tools, written against the GraphReader port (no query
// dialect here). Results are compact (counts first, then capped lists) so they cost the model
// few tokens. Traversals are breadth-first, one hop per store call, bounded by depth and node caps.

export const MAX_DEPTH = 5;
export const MAX_VISITED = 2000;
export const LIST_CAP = 60;

function clean<T extends Row>(row: T): T {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) if (v !== null && v !== undefined) out[k] = v;
  return out as T;
}

function sortRows<T extends { file?: string; start?: number; qname?: string }>(rows: T[]): T[] {
  return rows.sort(
    (a, b) =>
      (a.file ?? "").localeCompare(b.file ?? "") ||
      (a.start ?? 0) - (b.start ?? 0) ||
      (a.qname ?? "").localeCompare(b.qname ?? ""),
  );
}

/** Entities whose name or qualified name is `name` (exact; falls back to case-insensitive substring). */
export async function findEntity(g: GraphReader, repo: string, name: string, limit = 25): Promise<EntityRow[]> {
  const lim = Math.max(1, Math.min(200, Math.trunc(limit)));
  const exact = await g.findByName(repo, name, lim);
  if (exact.length > 0) return exact.map(clean);
  return (await g.searchByName(repo, name, lim)).map(clean);
}

export type Target = { path: string; name?: string };

/** Resolves {path, name?} to entity rows: the named entity (name or qualified name) or, without a name, the file. */
export async function resolveTargets(g: GraphReader, repo: string, targets: Target[]): Promise<EntityRow[]> {
  const out: EntityRow[] = [];
  for (const t of targets) {
    const rows = t.name ? await g.entitiesNamed(repo, t.path, t.name) : await g.fileNode(repo, t.path);
    if (rows.length === 0) {
      throw new QueryError(t.name ? `Entity not found: ${t.name} in ${t.path}` : `File not found: ${t.path}`);
    }
    out.push(...rows.map(clean));
  }
  return out;
}

/** Ids to traverse from: entities as given; a file target expands to the file and everything it declares. */
async function seedIds(g: GraphReader, repo: string, targets: EntityRow[]): Promise<string[]> {
  const ids = new Set(targets.map((t) => t.id));
  const files = targets.filter((t) => t.kind === "File").map((t) => t.file);
  if (files.length > 0) for (const id of await g.idsInFiles(repo, files)) ids.add(id);
  return [...ids];
}

type Reached = EntityRow & { distance: number; via: string };

async function bfs(
  g: GraphReader,
  repo: string,
  seeds: string[],
  direction: "in" | "out",
  depth: number,
): Promise<{ reached: Reached[]; truncated: boolean }> {
  const visited = new Set(seeds);
  const reached: Reached[] = [];
  let frontier = seeds;
  let truncated = false;
  // Dependents ("in"): whoever calls/references/extends t, plus the base method t overrides
  // (its callers may dispatch to t). Dependencies ("out"): what t uses, plus overrides of t.
  for (let d = 1; d <= depth && frontier.length > 0; d++) {
    const page = MAX_VISITED * 2;
    const rows = await g.neighbors(repo, frontier, direction, page);
    if (rows.length >= page) truncated = true; // the store capped this hop
    const next: string[] = [];
    for (const r of rows) {
      if (visited.has(r.id)) continue;
      if (visited.size >= MAX_VISITED) {
        truncated = true;
        break;
      }
      visited.add(r.id);
      next.push(r.id);
      reached.push(clean({ ...r, distance: d }));
    }
    frontier = next;
  }
  return { reached, truncated };
}

const TEST_EXPAND_DEPTH = 3;

/**
 * Only runnable tests: each reached helper/fixture (isTest, not an entry) becomes the entries that import it,
 * up to TEST_EXPAND_DEPTH hops. A helper no entry imports (pytest `conftest.py`, Jest setup files) is kept
 * as is: under-reporting tests is worse than over-reporting them.
 */
async function testEntries(g: GraphReader, repo: string, reached: Map<string, boolean>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const [file, entry] of reached) {
    if (entry) {
      out.add(file);
      continue;
    }
    const entries = await entriesImporting(g, repo, file);
    if (entries.size === 0) out.add(file);
    for (const e of entries) out.add(e);
  }
  return out;
}

/** Test entries that import `helper` through test files only, up to TEST_EXPAND_DEPTH hops. */
async function entriesImporting(g: GraphReader, repo: string, helper: string): Promise<Set<string>> {
  const found = new Set<string>();
  const seen = new Set([helper]);
  let frontier = [helper];
  for (let d = 1; d <= TEST_EXPAND_DEPTH && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const r of await g.importersOf(repo, frontier, MAX_VISITED)) {
      if (!r.isTest) continue;
      if (r.testEntry) found.add(r.file);
      else if (!seen.has(r.file)) {
        seen.add(r.file);
        next.push(r.file);
      }
    }
    frontier = next;
  }
  return found;
}

/** Files that import any of `files`, transitively up to `depth`. */
async function importers(
  g: GraphReader,
  repo: string,
  files: string[],
  depth: number,
): Promise<{ file: string; distance: number; isTest: boolean; testEntry: boolean }[]> {
  const seen = new Set(files);
  const out: { file: string; distance: number; isTest: boolean; testEntry: boolean }[] = [];
  let frontier = files;
  for (let d = 1; d <= depth && frontier.length > 0; d++) {
    const rows = await g.importersOf(repo, frontier, MAX_VISITED);
    const next: string[] = [];
    for (const r of rows) {
      if (seen.has(r.file)) continue;
      seen.add(r.file);
      next.push(r.file);
      out.push({ ...r, distance: d });
    }
    frontier = next;
  }
  return out;
}

function groupByFile(rows: Reached[]): { file: string; entities: string[]; minDistance: number }[] {
  const m = new Map<string, { file: string; entities: string[]; minDistance: number }>();
  for (const r of rows) {
    const g = m.get(r.file) ?? { file: r.file, entities: [], minDistance: r.distance };
    if (r.kind !== "File") g.entities.push(`${r.qname}${r.distance > 1 ? ` (d${r.distance})` : ""}`);
    g.minDistance = Math.min(g.minDistance, r.distance);
    m.set(r.file, g);
  }
  return [...m.values()].sort((a, b) => a.minDistance - b.minDistance || a.file.localeCompare(b.file));
}

export type PossibleCallerItem = {
  file: string;
  qname: string;
  line: number;
  /** Distinct qualified names of the methods the call may reach, sorted. */
  calls: string[];
  candidates: number;
  isTest?: boolean;
};

export type PossibleCallers = { total: number; truncated: boolean; items: PossibleCallerItem[] };

type CallSite = { row: PossibleCaller; calls: Set<string>; reachesTarget: boolean };

/** One entry per caller, line and candidate count: the candidates of a call are not separate callers. */
function callSites(rows: PossibleCaller[], targets: Set<string>): CallSite[] {
  const sites = new Map<string, CallSite>();
  for (const row of rows) {
    const key = `${row.id}\0${row.line}\0${row.candidates}`;
    const site = sites.get(key) ?? { row, calls: new Set<string>(), reachesTarget: false };
    site.calls.add(row.targetQname);
    site.reachesTarget ||= targets.has(row.targetId);
    sites.set(key, site);
  }
  return [...sites.values()];
}

/** Calls reaching a target first, then production before test code, then by position. */
function bySite(a: CallSite, b: CallSite): number {
  return (
    Number(b.reachesTarget) - Number(a.reachesTarget) ||
    Number(a.row.isTest) - Number(b.row.isTest) ||
    byCodeUnit(a.row.file, b.row.file) ||
    a.row.line - b.row.line ||
    byCodeUnit(a.row.qname, b.row.qname) ||
    a.row.candidates - b.row.candidates
  );
}

function callerItem({ row, calls }: CallSite): PossibleCallerItem {
  return {
    file: row.file,
    qname: row.qname,
    line: row.line,
    calls: [...calls].sort(byCodeUnit),
    candidates: row.candidates,
    ...(row.isTest ? { isTest: true } : {}),
  };
}

/**
 * Callers inferred by method name (MAY_CALL) of the targets and their dependents, leaving out those
 * already among them.
 */
async function possibleCallers(
  g: GraphReader,
  repo: string,
  seeds: string[],
  reached: Reached[],
): Promise<PossibleCallers> {
  const known = new Set([...seeds, ...reached.map((r) => r.id)]);
  const page = MAX_VISITED * 2;
  const rows = await g.possibleCallers(repo, [...known], page);
  const unknown = rows.filter((r) => !known.has(r.id));
  const found = callSites(unknown, new Set(seeds)).sort(bySite);
  const items = found.slice(0, LIST_CAP).map(callerItem);
  return { total: found.length, truncated: found.length > LIST_CAP || rows.length >= page, items };
}

export type ImpactResult = {
  targets: EntityRow[];
  summary: {
    directDependents: number;
    transitiveDependents: number;
    files: number;
    modules: string[];
    /** Files importing a target file without a resolved call/reference to it. */
    importerFiles: number;
    testFiles: number;
    truncated: boolean;
  };
  byFile: { file: string; entities: string[]; minDistance: number }[];
  importerFiles: string[];
  tests: string[];
  possibleCallers: PossibleCallers;
};

/** Who depends on the targets: callers/referrers/subclasses (transitive) plus files importing them. */
export async function impact(g: GraphReader, repo: string, targets: Target[], depth = 3): Promise<ImpactResult> {
  const d = Math.max(1, Math.min(MAX_DEPTH, Math.trunc(depth)));
  const resolved = await resolveTargets(g, repo, targets);
  const seeds = await seedIds(g, repo, resolved);
  const { reached, truncated } = await bfs(g, repo, seeds, "in", d);
  const targetFiles = [...new Set(resolved.map((t) => t.file))];
  // Direct importers only: real use further out is already found through calls/references;
  // following imports transitively drags in most of the module graph.
  const imp = await importers(g, repo, targetFiles, 1);
  const dependents = reached.filter((r) => !targetFiles.includes(r.file) || r.kind !== "File");
  const fileSet = new Set(dependents.map((r) => r.file).filter((f) => !targetFiles.includes(f)));
  const reachedTests = new Map<string, boolean>();
  for (const r of dependents) if (r.isTest) reachedTests.set(r.file, Boolean(r.testEntry));
  for (const i of imp) if (i.isTest) reachedTests.set(i.file, i.testEntry);
  const tests = await testEntries(g, repo, reachedTests);
  // Tests are reported separately; they do not make a change "cross-module".
  const modules = [
    ...new Set(
      dependents
        .filter((r) => !r.isTest)
        .map((r) => r.module)
        .filter((m): m is string => Boolean(m)),
    ),
  ].sort(byCodeUnit);
  const byFile = groupByFile(dependents);
  const importOnly = imp.filter((i) => !fileSet.has(i.file)).map((i) => i.file);
  return {
    targets: sortRows(resolved),
    summary: {
      directDependents: dependents.filter((r) => r.distance === 1).length,
      transitiveDependents: dependents.length,
      files: fileSet.size,
      modules,
      importerFiles: importOnly.length,
      testFiles: tests.size,
      truncated,
    },
    byFile: byFile.slice(0, LIST_CAP),
    importerFiles: importOnly.slice(0, LIST_CAP),
    tests: [...tests].sort(byCodeUnit).slice(0, LIST_CAP),
    possibleCallers: await possibleCallers(g, repo, seeds, reached),
  };
}

export type DependenciesResult = {
  targets: EntityRow[];
  summary: { direct: number; transitive: number; files: number; truncated: boolean };
  byFile: { file: string; entities: string[]; minDistance: number }[];
  importsFiles: string[];
  externalPackages: string[];
};

/** What the targets use: callees/referenced/base types (transitive), imported files and external packages. */
export async function dependencies(
  g: GraphReader,
  repo: string,
  targets: Target[],
  depth = 2,
): Promise<DependenciesResult> {
  const d = Math.max(1, Math.min(MAX_DEPTH, Math.trunc(depth)));
  const resolved = await resolveTargets(g, repo, targets);
  const seeds = await seedIds(g, repo, resolved);
  const { reached, truncated } = await bfs(g, repo, seeds, "out", d);
  const targetFiles = [...new Set(resolved.map((t) => t.file))];
  const imports = await g.importsOf(repo, targetFiles);
  const external = await g.externalPackages(repo, targetFiles);
  const byFile = groupByFile(reached);
  return {
    targets: sortRows(resolved),
    summary: {
      direct: reached.filter((r) => r.distance === 1).length,
      transitive: reached.length,
      files: new Set(reached.map((r) => r.file)).size,
      truncated,
    },
    byFile: byFile.slice(0, LIST_CAP),
    importsFiles: imports.slice(0, LIST_CAP),
    externalPackages: external,
  };
}

export type EstimateResult = {
  size: "S" | "M" | "L" | "XL";
  score: number;
  reasons: string[];
  signals: {
    targets: number;
    targetLoc: number;
    maxCyclomatic: number;
    exportedTargets: number;
    directDependents: number;
    transitiveDependents: number;
    dependentFiles: number;
    importerFiles: number;
    modulesTouched: string[];
    crossModule: string[];
    testFiles: number;
    commits180d: number;
    churn180d: number;
    hiddenCoupling: { file: string; coChanges: number }[];
    /** Callers inferred by method name; not part of the score. */
    possibleCallers: number;
    truncated: boolean;
  };
  testsToRun: string[];
  note: string;
};

/**
 * Raw change-size signals for a set of targets plus an uncalibrated heuristic size. The
 * signals are the product; the size is a starting point to be calibrated against history.
 */
export async function estimateChange(
  g: GraphReader,
  repo: string,
  targets: Target[],
  depth = 3,
): Promise<EstimateResult> {
  const imp = await impact(g, repo, targets, depth);
  const resolved = imp.targets;
  const targetFiles = [...new Set(resolved.map((t) => t.file))];
  const entities = resolved.filter((t) => t.kind !== "File");
  const measured = entities.length > 0 ? entities : resolved;
  const targetLoc = measured.reduce((s, t) => s + (t.loc ?? 0), 0);
  const maxCyclomatic = Math.max(0, ...resolved.map((t) => t.cc ?? 0));
  const exportedTargets = resolved.filter((t) => t.exported).length;
  const targetModules = new Set(resolved.map((t) => t.module).filter(Boolean));
  const crossModule = imp.summary.modules.filter((m) => !targetModules.has(m));

  const { commits, churn } = await g.fileHistory(repo, targetFiles);

  const affected = new Set([...targetFiles, ...imp.byFile.map((g) => g.file), ...imp.importerFiles]);
  const coupling = await g.coChanges(repo, targetFiles, 50);
  const hiddenCoupling = coupling.filter((r) => !affected.has(r.file)).slice(0, 10);

  let score = 0;
  const reasons: string[] = [];
  const files = imp.summary.files + imp.importerFiles.length;
  if (files > 15) {
    score += 3;
    reasons.push(`${files} dependent files (>15)`);
  } else if (files > 5) {
    score += 2;
    reasons.push(`${files} dependent files (6-15)`);
  } else if (files > 2) {
    score += 1;
    reasons.push(`${files} dependent files (3-5)`);
  }
  if (crossModule.length >= 2) {
    score += 2;
    reasons.push(`dependents in ${crossModule.length} other modules: ${crossModule.slice(0, 5).join(", ")}`);
  } else if (crossModule.length === 1) {
    score += 1;
    reasons.push(`dependents in another module: ${crossModule[0]}`);
  }
  if (exportedTargets > 0 && crossModule.length > 0) {
    score += 1;
    reasons.push("exported API used across modules");
  }
  if (maxCyclomatic >= 20) {
    score += 2;
    reasons.push(`very complex target (cyclomatic ${maxCyclomatic})`);
  } else if (maxCyclomatic >= 10) {
    score += 1;
    reasons.push(`complex target (cyclomatic ${maxCyclomatic})`);
  }
  if (imp.summary.testFiles === 0) {
    score += 1;
    reasons.push("no test reaches the targets");
  }
  if (commits >= 10) {
    score += 1;
    reasons.push(`hotspot: ${commits} commits in 180 days`);
  }
  if (hiddenCoupling.length > 0) {
    score += 1;
    reasons.push(`co-changes with ${hiddenCoupling.length} file(s) not linked in code`);
  }
  const size = score <= 1 ? "S" : score <= 3 ? "M" : score <= 5 ? "L" : "XL";

  return {
    size,
    score,
    reasons,
    signals: {
      targets: resolved.length,
      targetLoc,
      maxCyclomatic,
      exportedTargets,
      directDependents: imp.summary.directDependents,
      transitiveDependents: imp.summary.transitiveDependents,
      dependentFiles: imp.summary.files,
      importerFiles: imp.summary.importerFiles,
      modulesTouched: imp.summary.modules,
      crossModule,
      testFiles: imp.summary.testFiles,
      commits180d: commits,
      churn180d: churn,
      hiddenCoupling,
      possibleCallers: imp.possibleCallers.total,
      truncated: imp.summary.truncated,
    },
    testsToRun: imp.tests,
    note: "Heuristic size is uncalibrated; rely on the signals.",
  };
}

/** Test files that reach the targets through calls/references or (transitive) imports. */
export async function testsFor(g: GraphReader, repo: string, targets: Target[], depth = 4): Promise<string[]> {
  return (await impact(g, repo, targets, depth)).tests;
}

/** Ad-hoc read-only query in the backend's dialect (guarded, read-only, timeout, row cap). */
export function cypherRead(
  g: RawQueryPort,
  repo: string,
  query: string,
  params: Row = {},
  maxRows = 200,
): Promise<Row[]> {
  return g.rawQuery(repo, query, params, { maxRows, timeoutMs: 10_000 });
}
