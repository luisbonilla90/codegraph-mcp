import type { Db, Row } from "./neo4j.ts";

// Curated read-only queries behind the MCP tools. Results are compact (counts first, then
// capped lists) so they cost the model few tokens. Traversals are breadth-first, one hop per
// query, bounded by depth and node caps, so they stay fast on dense graphs.

export const CODE_EDGES = ["CALLS", "REFERENCES", "EXTENDS", "IMPLEMENTS"] as const;
const EDGE_PATTERN = CODE_EDGES.join("|");
export const MAX_DEPTH = 5;
export const MAX_VISITED = 2000;
export const LIST_CAP = 60;

export class QueryError extends Error {}

export type EntityRow = {
  id: string;
  kind: string;
  file: string;
  qname: string;
  start?: number;
  end?: number;
  loc?: number;
  cc?: number;
  exported?: boolean;
  fanIn?: number;
  fanOut?: number;
  isTest?: boolean;
  module?: string;
};

const ENTITY_FIELDS =
  "n.id AS id, n.kind AS kind, n.file AS file, coalesce(n.qname, n.name) AS qname, n.start AS start, n.end AS end, " +
  "n.loc AS loc, n.cc AS cc, n.exported AS exported, n.fanIn AS fanIn, n.fanOut AS fanOut, n.isTest AS isTest, n.module AS module";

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
export async function findEntity(db: Db, repo: string, name: string, limit = 25): Promise<EntityRow[]> {
  // Integer literal, not a parameter: JS numbers travel as floats and LIMIT rejects 25.0.
  const lim = Math.max(1, Math.min(200, Math.trunc(limit)));
  const exact = await db.read(
    `MATCH (n:CodeNode {repo: $repo}) WHERE n.kind <> 'Folder' AND (n.name = $name OR n.qname = $name)
     RETURN ${ENTITY_FIELDS} ORDER BY file, start LIMIT ${lim}`,
    { repo, name },
  );
  if (exact.length > 0) return exact.map((r) => clean(r as EntityRow));
  const fuzzy = await db.read(
    `MATCH (n:CodeNode {repo: $repo}) WHERE n.kind <> 'Folder' AND toLower(coalesce(n.qname, n.name)) CONTAINS toLower($name)
     RETURN ${ENTITY_FIELDS} ORDER BY size(coalesce(n.qname, n.name)), file LIMIT ${lim}`,
    { repo, name },
  );
  return fuzzy.map((r) => clean(r as EntityRow));
}

export type Target = { path: string; name?: string };

/** Resolves {path, name?} to entity rows: the named entity (name or qualified name) or, without a name, the file. */
export async function resolveTargets(db: Db, repo: string, targets: Target[]): Promise<EntityRow[]> {
  const out: EntityRow[] = [];
  for (const t of targets) {
    const rows = t.name
      ? await db.read(
          `MATCH (n:CodeNode {repo: $repo, file: $path}) WHERE n.kind <> 'File' AND (n.name = $name OR n.qname = $name)
           RETURN ${ENTITY_FIELDS} ORDER BY start`,
          { repo, path: t.path, name: t.name },
        )
      : await db.read(`MATCH (n:CodeNode:File {repo: $repo, file: $path}) RETURN ${ENTITY_FIELDS}`, {
          repo,
          path: t.path,
        });
    if (rows.length === 0) {
      throw new QueryError(t.name ? `Entity not found: ${t.name} in ${t.path}` : `File not found: ${t.path}`);
    }
    out.push(...rows.map((r) => clean(r as EntityRow)));
  }
  return out;
}

/** Ids to traverse from: entities as given; a file target expands to the file and everything it declares. */
async function seedIds(db: Db, repo: string, targets: EntityRow[]): Promise<string[]> {
  const ids = new Set(targets.map((t) => t.id));
  const files = targets.filter((t) => t.kind === "File").map((t) => t.file);
  if (files.length > 0) {
    const rows = await db.read("MATCH (n:CodeNode {repo: $repo}) WHERE n.file IN $files RETURN n.id AS id", {
      repo,
      files,
    });
    for (const r of rows) ids.add(r.id as string);
  }
  return [...ids];
}

type Reached = EntityRow & { distance: number; via: string };

async function bfs(
  db: Db,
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
  const [edge, override] =
    direction === "in"
      ? [`(n:CodeNode)-[r:${EDGE_PATTERN}]->(t:CodeNode)`, "(t:CodeNode)-[r:OVERRIDES]->(n:CodeNode)"]
      : [`(t:CodeNode)-[r:${EDGE_PATTERN}]->(n:CodeNode)`, "(n:CodeNode)-[r:OVERRIDES]->(t:CodeNode)"];
  for (let d = 1; d <= depth && frontier.length > 0; d++) {
    const rows = await db.read(
      `UNWIND $frontier AS tid
       CALL (tid) {
         MATCH ${edge} WHERE t.id = tid RETURN n, type(r) AS via
         UNION
         MATCH ${override} WHERE t.id = tid RETURN n, type(r) AS via
       }
       WITH n, collect(DISTINCT via) AS vias WHERE n.repo = $repo
       RETURN ${ENTITY_FIELDS}, vias[0] AS via`,
      { frontier, repo },
      { maxRows: MAX_VISITED * 2 },
    );
    const next: string[] = [];
    for (const r of rows) {
      const id = r.id as string;
      if (visited.has(id)) continue;
      if (visited.size >= MAX_VISITED) {
        truncated = true;
        break;
      }
      visited.add(id);
      next.push(id);
      reached.push(clean({ ...(r as EntityRow), distance: d, via: r.via as string }));
    }
    frontier = next;
  }
  return { reached, truncated };
}

/** Files that import any of `files`, transitively up to `depth`. */
async function importers(
  db: Db,
  repo: string,
  files: string[],
  depth: number,
): Promise<{ file: string; distance: number; isTest: boolean }[]> {
  const seen = new Set(files);
  const out: { file: string; distance: number; isTest: boolean }[] = [];
  let frontier = files;
  for (let d = 1; d <= depth && frontier.length > 0; d++) {
    const rows = await db.read(
      `MATCH (a:CodeNode:File {repo: $repo})-[:IMPORTS]->(b:CodeNode:File {repo: $repo}) WHERE b.file IN $frontier
       RETURN DISTINCT a.file AS file, coalesce(a.isTest, false) AS isTest`,
      { repo, frontier },
      { maxRows: MAX_VISITED },
    );
    const next: string[] = [];
    for (const r of rows) {
      const file = r.file as string;
      if (seen.has(file)) continue;
      seen.add(file);
      next.push(file);
      out.push({ file, distance: d, isTest: Boolean(r.isTest) });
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
};

/** Who depends on the targets: callers/referrers/subclasses (transitive) plus files importing them. */
export async function impact(db: Db, repo: string, targets: Target[], depth = 3): Promise<ImpactResult> {
  const d = Math.max(1, Math.min(MAX_DEPTH, Math.trunc(depth)));
  const resolved = await resolveTargets(db, repo, targets);
  const seeds = await seedIds(db, repo, resolved);
  const { reached, truncated } = await bfs(db, repo, seeds, "in", d);
  const targetFiles = [...new Set(resolved.map((t) => t.file))];
  // Direct importers only: real use further out is already found through calls/references;
  // following imports transitively drags in most of the module graph.
  const imp = await importers(db, repo, targetFiles, 1);
  const dependents = reached.filter((r) => !targetFiles.includes(r.file) || r.kind !== "File");
  const fileSet = new Set(dependents.map((r) => r.file).filter((f) => !targetFiles.includes(f)));
  const tests = new Set<string>();
  for (const r of dependents) if (r.isTest) tests.add(r.file);
  for (const i of imp) if (i.isTest) tests.add(i.file);
  // Tests are reported separately; they do not make a change "cross-module".
  const modules = [
    ...new Set(
      dependents
        .filter((r) => !r.isTest)
        .map((r) => r.module)
        .filter((m): m is string => Boolean(m)),
    ),
  ].sort();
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
    tests: [...tests].sort().slice(0, LIST_CAP),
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
export async function dependencies(db: Db, repo: string, targets: Target[], depth = 2): Promise<DependenciesResult> {
  const d = Math.max(1, Math.min(MAX_DEPTH, Math.trunc(depth)));
  const resolved = await resolveTargets(db, repo, targets);
  const seeds = await seedIds(db, repo, resolved);
  const { reached, truncated } = await bfs(db, repo, seeds, "out", d);
  const targetFiles = [...new Set(resolved.map((t) => t.file))];
  const imports = await db.read(
    `MATCH (a:CodeNode:File {repo: $repo})-[:IMPORTS]->(b:CodeNode:File) WHERE a.file IN $files
     RETURN DISTINCT b.file AS file ORDER BY file`,
    { repo, files: targetFiles },
  );
  const external = await db.read(
    `MATCH (a:CodeNode:File {repo: $repo}) WHERE a.file IN $files AND a.external IS NOT NULL
     UNWIND a.external AS pkg RETURN DISTINCT pkg ORDER BY pkg`,
    { repo, files: targetFiles },
  );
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
    importsFiles: imports.map((r) => r.file as string).slice(0, LIST_CAP),
    externalPackages: external.map((r) => r.pkg as string),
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
    truncated: boolean;
  };
  testsToRun: string[];
  note: string;
};

/**
 * Raw change-size signals for a set of targets plus an uncalibrated heuristic size. The
 * signals are the product; the size is a starting point to be calibrated against history.
 */
export async function estimateChange(db: Db, repo: string, targets: Target[], depth = 3): Promise<EstimateResult> {
  const imp = await impact(db, repo, targets, depth);
  const resolved = imp.targets;
  const targetFiles = [...new Set(resolved.map((t) => t.file))];
  const entities = resolved.filter((t) => t.kind !== "File");
  const measured = entities.length > 0 ? entities : resolved;
  const targetLoc = measured.reduce((s, t) => s + (t.loc ?? 0), 0);
  const maxCyclomatic = Math.max(0, ...resolved.map((t) => t.cc ?? 0));
  const exportedTargets = resolved.filter((t) => t.exported).length;
  const targetModules = new Set(resolved.map((t) => t.module).filter(Boolean));
  const crossModule = imp.summary.modules.filter((m) => !targetModules.has(m));

  const history = await db.read(
    `MATCH (f:CodeNode:File {repo: $repo}) WHERE f.file IN $files
     RETURN sum(coalesce(f.commits, 0)) AS commits, sum(coalesce(f.churn, 0)) AS churn`,
    { repo, files: targetFiles },
  );
  const commits = Number(history[0]?.commits ?? 0);
  const churn = Number(history[0]?.churn ?? 0);

  const affected = new Set([...targetFiles, ...imp.byFile.map((g) => g.file), ...imp.importerFiles]);
  const coupling = await db.read(
    `MATCH (a:CodeNode:File {repo: $repo})-[c:CO_CHANGES]-(b:CodeNode:File) WHERE a.file IN $files
     RETURN b.file AS file, max(c.count) AS coChanges ORDER BY coChanges DESC, file LIMIT 50`,
    { repo, files: targetFiles },
  );
  const hiddenCoupling = coupling
    .filter((r) => !affected.has(r.file as string))
    .slice(0, 10)
    .map((r) => ({ file: r.file as string, coChanges: Number(r.coChanges) }));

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
      truncated: imp.summary.truncated,
    },
    testsToRun: imp.tests,
    note: "Heuristic size is uncalibrated; rely on the signals.",
  };
}

/** Test files that reach the targets through calls/references or (transitive) imports. */
export async function testsFor(db: Db, repo: string, targets: Target[], depth = 4): Promise<string[]> {
  return (await impact(db, repo, targets, depth)).tests;
}

/** Arbitrary read-only Cypher (READ transaction, timeout, row cap). */
export async function cypherRead(db: Db, query: string, params: Row = {}, maxRows = 200): Promise<Row[]> {
  return db.read(query, params, { maxRows, timeoutMs: 10_000 });
}
