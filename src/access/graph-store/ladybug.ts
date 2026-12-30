import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import lbug from "@ladybugdb/core";
import { type ErrorCode, withCode } from "../../contracts/errors.ts";
import {
  CODE_EDGES,
  type Direction,
  type EntityRow,
  type ExcludedTarget,
  type GraphStore,
  type Neighbor,
  type PossibleCaller,
  type Projection,
  type ReadOptions,
  type Row,
} from "../../contracts/store.ts";
import { byCodeUnit } from "../../utilities/compare.ts";
import { onExit } from "../../utilities/fsutil.ts";
import { CSV_OPTIONS, pathLiteral, writeCsv } from "./csv.ts";
import { CORE_REL_TYPES, chunks, groupBy, isScalar } from "./projection.ts";
import { assertSafeReadQuery } from "./query-guard.ts";

// LadybugDB (maintained fork of Kùzu) backend: an embedded graph database, one file per repo
// under $CODEGRAPH_HOME/ladybug. No server, no network. A reload builds a fresh file in a private
// temporary directory next to the old one and renames it into place, so readers (other MCP
// servers, opened read-only) never see a half-loaded graph; they reopen when the file changes.
// The build bulk-loads with COPY from CSV files written in that directory (see csv.ts).
// Within a process, all work on one repo is serialized. The read-only database is cached; each read
// gets its own connection: an executed prepared statement pins buffer pool memory until it is
// garbage collected or its connection is closed, and the API cannot close a statement.
// Assumes POSIX rename semantics (Linux, macOS).
//
// Schema (single node table: filter on kind, no per-kind labels):
//   (:CodeNode {id, repo, kind, name, qname, file, module, startLine, endLine, loc, cc, fanIn,
//               fanOut, exported, isTest, sha, external, commits, churn, authors, lastChange, inference, extra})
//   (:CodeRepo {id, path, head, generator, loadedAt, stats})
//   one REL table per type (CONTAINS also from CodeRepo); columns count, line, jsx, `new`,
//   usage, dynamic, typeOnly, candidates, extra. `extra` holds any other scalar property as JSON.

export type ColumnType = "STRING" | "INT64" | "BOOLEAN" | "STRING[]";

/** [projection property, column, type]. */
const NODE_COLUMNS: [string, string, ColumnType][] = [
  ["id", "id", "STRING"],
  ["repo", "repo", "STRING"],
  ["kind", "kind", "STRING"],
  ["name", "name", "STRING"],
  ["qname", "qname", "STRING"],
  ["file", "file", "STRING"],
  ["module", "module", "STRING"],
  ["start", "startLine", "INT64"],
  ["end", "endLine", "INT64"],
  ["loc", "loc", "INT64"],
  ["cc", "cc", "INT64"],
  ["fanIn", "fanIn", "INT64"],
  ["fanOut", "fanOut", "INT64"],
  ["exported", "exported", "BOOLEAN"],
  ["isTest", "isTest", "BOOLEAN"],
  ["testEntry", "testEntry", "BOOLEAN"],
  ["sha", "sha", "STRING"],
  ["external", "external", "STRING[]"],
  ["commits", "commits", "INT64"],
  ["churn", "churn", "INT64"],
  ["authors", "authors", "INT64"],
  ["lastChange", "lastChange", "INT64"],
  ["inference", "inference", "STRING"],
];

const REL_COLUMNS: [string, string, ColumnType][] = [
  ["count", "count", "INT64"],
  ["line", "line", "INT64"],
  ["jsx", "jsx", "BOOLEAN"],
  ["new", "new", "BOOLEAN"],
  ["usage", "usage", "STRING"],
  ["dynamic", "dynamic", "BOOLEAN"],
  ["typeOnly", "typeOnly", "BOOLEAN"],
  ["candidates", "candidates", "INT64"],
];

const MB = 1024 * 1024;
export const READER_BUFFER_BYTES = 256 * MB;
/** Writer buffer pool: grows with the graph, between 256 MB and 1 GB. */
export function writerBufferBytes(items: number): number {
  return Math.min(1024 * MB, Math.max(256 * MB, items * 4096));
}
/** Upper bound of one repo's database (virtual address space reserved per open file: 16 GiB). */
export const MAX_DB_BYTES = 2 ** 34;
const BUILD_PREFIX = ".build-";
const BATCH = 5000;
const DEFAULT_TIMEOUT_MS = 15_000;
const WRITE_REFUSED = "Cannot execute write operations in a read-only query";

function fits(v: unknown, t: ColumnType): boolean {
  if (t === "STRING") return typeof v === "string";
  if (t === "INT64") return typeof v === "number" && Number.isFinite(v);
  if (t === "BOOLEAN") return typeof v === "boolean";
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/** Typed row for a table: known columns (null when absent or mistyped), the rest as JSON in `extra`. */
export function toColumns(props: Row, columns: [string, string, ColumnType][]): Row {
  const out: Row = {};
  const typeOf = new Map<string, ColumnType>();
  for (const [prop, col, t] of columns) {
    typeOf.set(prop, t);
    const v = props[prop];
    out[col] = fits(v, t) ? (t === "INT64" ? Math.trunc(v as number) : v) : null;
  }
  const extra: Row = {};
  for (const [k, v] of Object.entries(props)) {
    const t = typeOf.get(k);
    if (t && fits(v, t)) continue;
    if (isScalar(v) || Array.isArray(v)) extra[k] = v;
  }
  out.extra = Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
  return out;
}

const ident = (c: string) => `\`${c}\``;
const ddlColumns = (cols: [string, string, ColumnType][]) => cols.map(([, c, t]) => `${ident(c)} ${t}`).join(", ");

const ENTITY_FIELDS =
  "n.id AS id, n.kind AS kind, n.file AS file, coalesce(n.qname, n.name) AS qname, n.startLine AS startLine, " +
  "n.endLine AS endLine, n.loc AS loc, n.cc AS cc, n.exported AS exported, n.fanIn AS fanIn, n.fanOut AS fanOut, " +
  "n.isTest AS isTest, coalesce(n.testEntry, n.isTest) AS testEntry, n.module AS module, n.inference AS inference";

/** Maps column names back to the shared EntityRow shape. */
function entity(r: Row): EntityRow {
  const { startLine, endLine, ...rest } = r;
  return { ...rest, start: startLine, end: endLine } as EntityRow;
}

type Conn = InstanceType<typeof lbug.Connection>;
type Db = InstanceType<typeof lbug.Database>;
type Reader = { db: Db; sig: string };

/** Engine values to JSON-safe data: BIGINT sums/counts, dates, nested nodes/rels/lists. */
export function plain(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
    const out: Row = {};
    for (const [k, x] of Object.entries(v)) out[k] = plain(x);
    return out;
  }
  return v;
}

async function run(conn: Conn, query: string, params: Row = {}, maxRows = Number.POSITIVE_INFINITY): Promise<Row[]> {
  const st = await conn.prepare(query);
  if (!st.isSuccess()) throw new Error(st.getErrorMessage());
  const res = await conn.execute(st, params as Record<string, never>);
  const r = Array.isArray(res) ? res[res.length - 1] : res;
  return drain(r, maxRows);
}

/** Up to `maxRows` rows of a result; always closed, an open one keeps its memory after the connection. */
async function drain(r: InstanceType<typeof lbug.QueryResult>, maxRows: number): Promise<Row[]> {
  try {
    const out: Row[] = [];
    while (out.length < maxRows && r.hasNext()) out.push(plain(await r.getNext()) as Row);
    return out;
  } finally {
    r.close();
  }
}

/** Runs a step of a raw query, coding what it throws; the error's class and message are kept. */
async function coded<T>(code: () => ErrorCode, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw withCode(code(), error);
  }
}

/**
 * Loads `rows` into `table` through a CSV file in `work`, removed again. The engine's message quotes
 * the offending line, key or path, and reaches the client: only its kind is kept.
 */
async function copyRows(conn: Conn, work: string, table: string, rows: Iterable<unknown[]>, pair = ""): Promise<void> {
  const file = join(work, "rows.csv");
  try {
    if (writeCsv(file, rows) === 0) return;
    const query = `COPY ${table} FROM ${pathLiteral(file)} (${CSV_OPTIONS}${pair})`;
    await run(conn, query).catch((e: Error) => {
      const kind = /^([A-Z][a-z]+(?: [a-z]+)? exception):/.exec(e.message)?.[1] ?? "engine error";
      throw new Error(`Graph load failed while copying ${table}: ${kind}`);
    });
  } finally {
    rmSync(file, { force: true });
  }
}

export function dbFileName(repo: string): string {
  const slug = repo.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40);
  return `${slug}-${createHash("sha256").update(repo).digest("hex").slice(0, 12)}.lbug`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class LadybugStore implements GraphStore {
  readonly dialect = "ladybug" as const;
  readonly dir: string;
  private readers = new Map<string, Reader>();
  private queues = new Map<string, Promise<unknown>>();

  constructor(dir: string) {
    this.dir = dir;
  }

  fileFor(repo: string): string {
    return join(this.dir, dbFileName(repo));
  }

  /** Runs `fn` after every earlier operation on `repo` in this process has finished. */
  private serialized<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(repo) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.queues.set(repo, settled);
    void settled.then(() => {
      if (this.queues.get(repo) === settled) this.queues.delete(repo);
    });
    return next;
  }

  /**
   * Read-only database of the repo's current file, reopened when the file was replaced.
   * A missing or unopenable file (truncated, older storage format) reads as "not loaded",
   * so the next sync rebuilds it. Call only inside serialized().
   */
  private async reader(repo: string): Promise<Db | undefined> {
    const file = this.fileFor(repo);
    const cur = this.readers.get(repo);
    let sig: string;
    try {
      const st = statSync(file);
      sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      await this.drop(repo);
      return undefined;
    }
    if (cur?.sig === sig) return cur.db;
    await this.drop(repo);
    let db: Db | undefined;
    try {
      db = new lbug.Database(file, READER_BUFFER_BYTES, undefined, true, MAX_DB_BYTES);
      await db.init();
      this.readers.set(repo, { db, sig });
      return db;
    } catch {
      await db?.close().catch(() => undefined);
      return undefined;
    }
  }

  private async drop(repo: string): Promise<void> {
    const r = this.readers.get(repo);
    if (!r) return;
    this.readers.delete(repo);
    await r.db.close();
  }

  /** Runs `fn` on a fresh connection, closed afterwards to release what its statements hold. */
  private withReader(repo: string, fn: (conn: Conn) => Promise<Row[]>): Promise<Row[]> {
    return this.serialized(repo, async () => {
      const db = await this.reader(repo);
      if (!db) return [];
      const conn = new lbug.Connection(db);
      try {
        await conn.init();
        return await fn(conn);
      } finally {
        await conn.close();
      }
    });
  }

  private read(repo: string, query: string, params: Row = {}, maxRows?: number): Promise<Row[]> {
    return this.withReader(repo, (conn) => {
      conn.setQueryTimeout(DEFAULT_TIMEOUT_MS);
      return run(conn, query, { repo, ...params }, maxRows);
    });
  }

  async loadedFrom(repo: string): Promise<string | null> {
    const rows = await this.read(repo, "MATCH (r:CodeRepo) WHERE r.id = $repo RETURN coalesce(r.path, '') AS path");
    return rows.length > 0 ? (rows[0].path as string) : null;
  }

  async findByName(repo: string, name: string, limit: number): Promise<EntityRow[]> {
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode) WHERE n.repo = $repo AND n.kind <> 'Folder' AND (n.name = $name OR n.qname = $name)
       RETURN ${ENTITY_FIELDS} ORDER BY file, startLine LIMIT ${Math.max(1, Math.trunc(limit))}`,
      { name },
    );
    return rows.map(entity);
  }

  async searchByName(repo: string, fragment: string, limit: number): Promise<EntityRow[]> {
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode) WHERE n.repo = $repo AND n.kind <> 'Folder' AND lower(coalesce(n.qname, n.name)) CONTAINS lower($name)
       RETURN ${ENTITY_FIELDS}, size(coalesce(n.qname, n.name)) AS len
       ORDER BY len, file, startLine LIMIT ${Math.max(1, Math.trunc(limit))}`,
      { name: fragment },
    );
    return rows.map(({ len: _len, ...r }) => entity(r));
  }

  async entitiesNamed(repo: string, file: string, name: string): Promise<EntityRow[]> {
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode) WHERE n.repo = $repo AND n.file = $path AND n.kind <> 'File' AND (n.name = $name OR n.qname = $name)
       RETURN ${ENTITY_FIELDS} ORDER BY startLine`,
      { path: file, name },
    );
    return rows.map(entity);
  }

  async fileNode(repo: string, file: string): Promise<EntityRow[]> {
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode) WHERE n.repo = $repo AND n.file = $path AND n.kind = 'File' RETURN ${ENTITY_FIELDS}`,
      { path: file },
    );
    return rows.map(entity);
  }

  async entitiesIn(repo: string, files: string[]): Promise<EntityRow[]> {
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode) WHERE n.repo = $repo AND n.file IN $files AND n.kind <> 'File' AND n.kind <> 'Folder'
       RETURN ${ENTITY_FIELDS} ORDER BY file, startLine, qname, id`,
      { files },
    );
    return rows.map(entity);
  }

  async idsInFiles(repo: string, files: string[]): Promise<string[]> {
    const rows = await this.read(
      repo,
      "MATCH (n:CodeNode) WHERE n.repo = $repo AND n.file IN $files RETURN n.id AS id ORDER BY id",
      { files },
    );
    return rows.map((r) => r.id as string);
  }

  async neighbors(repo: string, ids: string[], direction: Direction, maxRows: number): Promise<Neighbor[]> {
    const edges = CODE_EDGES.join("|");
    const [edge, override] =
      direction === "in"
        ? [`(n:CodeNode)-[r:${edges}]->(t:CodeNode)`, "(t:CodeNode)-[r:OVERRIDES]->(n:CodeNode)"]
        : [`(t:CodeNode)-[r:${edges}]->(n:CodeNode)`, "(n:CodeNode)-[r:OVERRIDES]->(t:CodeNode)"];
    const rows = await this.read(
      repo,
      `MATCH ${edge} WHERE t.id IN $ids AND n.repo = $repo RETURN ${ENTITY_FIELDS}, label(r) AS via
       UNION
       MATCH ${override} WHERE t.id IN $ids AND n.repo = $repo RETURN ${ENTITY_FIELDS}, label(r) AS via`,
      { ids },
    );
    return rows
      .map((r) => entity(r) as Neighbor)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.via < b.via ? -1 : a.via > b.via ? 1 : 0))
      .slice(0, maxRows);
  }

  async possibleCallers(repo: string, ids: string[], maxRows: number): Promise<PossibleCaller[]> {
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode)-[r:MAY_CALL]->(t:CodeNode) WHERE t.id IN $ids AND n.repo = $repo
       RETURN n.id AS id, n.file AS file, coalesce(n.qname, n.name) AS qname, coalesce(n.isTest, false) AS isTest,
              r.line AS line, t.id AS targetId, t.file AS targetFile, coalesce(t.qname, t.name) AS targetQname,
              r.candidates AS candidates
       ORDER BY file, line, qname, id, targetFile, targetQname, targetId`,
      { ids },
      maxRows,
    );
    return rows as PossibleCaller[];
  }

  async excludedFromInference(repo: string, ids: string[]): Promise<ExcludedTarget[]> {
    const fields = "n.file AS file, coalesce(n.qname, n.name) AS name, n.inference AS reason";
    const rows = await this.read(
      repo,
      `MATCH (n:CodeNode) WHERE n.id IN $ids AND n.repo = $repo AND n.inference IS NOT NULL RETURN ${fields}
       UNION
       MATCH (c:CodeNode)-[:CONTAINS]->(n:CodeNode)
       WHERE c.id IN $ids AND c.kind = 'Class' AND n.repo = $repo AND n.inference IS NOT NULL RETURN ${fields}`,
      { ids },
    );
    return rows as ExcludedTarget[];
  }

  async importersOf(
    repo: string,
    files: string[],
    maxRows: number,
  ): Promise<{ file: string; isTest: boolean; testEntry: boolean }[]> {
    const rows = await this.read(
      repo,
      `MATCH (a:CodeNode)-[:IMPORTS]->(b:CodeNode)
       WHERE a.repo = $repo AND b.repo = $repo AND a.kind = 'File' AND b.kind = 'File' AND b.file IN $files
       RETURN DISTINCT a.file AS file, coalesce(a.isTest, false) AS isTest,
              coalesce(a.testEntry, a.isTest, false) AS testEntry ORDER BY file`,
      { files },
      maxRows,
    );
    return rows.map((r) => ({ file: r.file as string, isTest: Boolean(r.isTest), testEntry: Boolean(r.testEntry) }));
  }

  async importsOf(repo: string, files: string[]): Promise<string[]> {
    const rows = await this.read(
      repo,
      `MATCH (a:CodeNode)-[:IMPORTS]->(b:CodeNode)
       WHERE a.repo = $repo AND a.kind = 'File' AND b.kind = 'File' AND a.file IN $files
       RETURN DISTINCT b.file AS file ORDER BY file`,
      { files },
    );
    return rows.map((r) => r.file as string);
  }

  async externalPackages(repo: string, files: string[]): Promise<string[]> {
    const rows = await this.read(
      repo,
      `MATCH (a:CodeNode) WHERE a.repo = $repo AND a.kind = 'File' AND a.file IN $files AND a.external IS NOT NULL
       UNWIND a.external AS pkg RETURN DISTINCT pkg ORDER BY pkg`,
      { files },
    );
    return rows.map((r) => r.pkg as string);
  }

  async fileHistory(repo: string, files: string[]): Promise<{ commits: number; churn: number }> {
    const rows = await this.read(
      repo,
      `MATCH (f:CodeNode) WHERE f.repo = $repo AND f.kind = 'File' AND f.file IN $files
       RETURN sum(coalesce(f.commits, 0)) AS commits, sum(coalesce(f.churn, 0)) AS churn`,
      { files },
    );
    return { commits: Number(rows[0]?.commits ?? 0), churn: Number(rows[0]?.churn ?? 0) };
  }

  async coChanges(repo: string, files: string[], limit: number): Promise<{ file: string; coChanges: number }[]> {
    const rows = await this.read(
      repo,
      `MATCH (a:CodeNode)-[c:CO_CHANGES]-(b:CodeNode) WHERE a.repo = $repo AND a.kind = 'File' AND a.file IN $files
       RETURN b.file AS file, max(c.count) AS coChanges ORDER BY coChanges DESC, file LIMIT ${Math.max(1, Math.trunc(limit))}`,
      { files },
    );
    return rows.map((r) => ({ file: r.file as string, coChanges: Number(r.coChanges) }));
  }

  async rawQuery(repo: string, query: string, params: Row, options: ReadOptions): Promise<Row[]> {
    assertSafeReadQuery(query);
    return this.withReader(repo, async (conn) => {
      const st = await coded(
        () => "parse",
        async () => {
          const prepared = await conn.prepare(query);
          if (!prepared.isSuccess()) throw new Error(prepared.getErrorMessage());
          return prepared;
        },
      );
      if (!st.isReadOnly()) throw withCode("guard", new Error(WRITE_REFUSED));
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      conn.setQueryTimeout(timeoutMs);
      const t0 = performance.now();
      // The engine does not type its errors: one raised after the whole timeout is the timeout.
      return coded(
        () => (performance.now() - t0 >= timeoutMs ? "timeout" : "engine"),
        async () => {
          const res = await conn.execute(st, { ...params, repo } as unknown as Record<string, never>);
          const r = Array.isArray(res) ? res[res.length - 1] : res;
          return drain(r, options.maxRows ?? 500);
        },
      );
    });
  }

  /** Removes build directories left by processes that died mid-build. */
  private sweepBuilds(): void {
    for (const name of readdirSync(this.dir)) {
      const pid = Number(name.startsWith(BUILD_PREFIX) ? name.slice(BUILD_PREFIX.length).split("-")[0] : Number.NaN);
      if (pid > 0 && pid !== process.pid && !pidAlive(pid))
        rmSync(join(this.dir, name), { recursive: true, force: true });
    }
  }

  /** Builds the repo's database in a private temp dir, then renames it over the current one. */
  replaceRepo(p: Projection): Promise<void> {
    return this.serialized(p.repo, async () => {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.sweepBuilds();
      await this.drop(p.repo); // free the reader's buffer pool while building
      const work = mkdtempSync(join(this.dir, `${BUILD_PREFIX}${process.pid}-`)); // 0700
      const tmp = join(work, "db.lbug");
      const discard = () => rmSync(work, { recursive: true, force: true });
      const unregister = onExit(discard); // an exit mid-load skips the finally below
      try {
        const db = new lbug.Database(
          tmp,
          writerBufferBytes(p.nodes.length + p.rels.length),
          undefined,
          false,
          MAX_DB_BYTES,
        );
        const conn = new lbug.Connection(db);
        try {
          await conn.init();
          await this.load(conn, p, work);
        } finally {
          await conn.close();
          await db.close();
        }
        chmodSync(tmp, 0o600);
        renameSync(tmp, this.fileFor(p.repo));
      } finally {
        discard();
        unregister();
      }
    });
  }

  /** Fills an empty database in the build directory `work` with the projection. */
  private async load(conn: Conn, p: Projection, work: string): Promise<void> {
    const relTypes = [...new Set([...CORE_REL_TYPES, ...p.rels.map((r) => r.type)])].sort(byCodeUnit);
    await run(conn, `CREATE NODE TABLE CodeNode(${ddlColumns(NODE_COLUMNS)}, extra STRING, PRIMARY KEY (id))`);
    await run(
      conn,
      "CREATE NODE TABLE CodeRepo(id STRING, path STRING, head STRING, generator STRING, loadedAt TIMESTAMP, stats STRING, PRIMARY KEY (id))",
    );
    for (const type of relTypes) {
      const pairs =
        type === "CONTAINS" ? "FROM CodeRepo TO CodeNode, FROM CodeNode TO CodeNode" : "FROM CodeNode TO CodeNode";
      // type comes from relType(): always [A-Z_][A-Z0-9_]*.
      await run(conn, `CREATE REL TABLE ${ident(type)}(${pairs}, ${ddlColumns(REL_COLUMNS)}, extra STRING)`);
    }
    // CSV cannot carry string lists: those columns load as null and are set afterwards.
    const lists = new Map<string, { id: unknown; v: unknown }[]>(
      NODE_COLUMNS.filter(([, , t]) => t === "STRING[]").map(([, c]) => [c, []]),
    );
    const ids = new Set<unknown>();
    function* nodeRows() {
      for (const n of p.nodes) {
        const row = toColumns(n.props, NODE_COLUMNS);
        ids.add(row.id);
        yield [
          ...NODE_COLUMNS.map(([, c]) => {
            const list = lists.get(c);
            if (!list) return row[c];
            if (row[c] !== null) list.push({ id: row.id, v: row[c] });
            return null;
          }),
          row.extra,
        ];
      }
    }
    await copyRows(conn, work, "CodeNode", nodeRows());
    for (const [column, values] of lists) {
      const set = `SET n.${ident(column)} = CAST(r.v AS STRING[])`;
      for (const rows of chunks(values, BATCH)) {
        await run(conn, `UNWIND $rows AS r MATCH (n:CodeNode {id: r.id}) ${set}`, { rows });
      }
    }
    const relRow = (s: string, t: string, props: Row) => {
      const row = toColumns(props, REL_COLUMNS);
      return [s, t, ...REL_COLUMNS.map(([, c]) => row[c]), row.extra];
    };
    for (const [type, rels] of groupBy(p.rels, (r) => r.type)) {
      // A relationship without both ends is left out (COPY would fail the whole load).
      function* rows() {
        for (const r of rels) if (ids.has(r.s) && ids.has(r.t)) yield relRow(r.s, r.t, r.p);
      }
      const pair = type === "CONTAINS" ? ", from='CodeNode', to='CodeNode'" : "";
      await copyRows(conn, work, ident(type), rows(), pair);
    }
    await run(
      conn,
      "CREATE (r:CodeRepo {id: $repo, path: $path, head: $head, generator: $generator, loadedAt: current_timestamp(), stats: $stats})",
      { repo: p.repo, ...p.meta },
    );
    const roots = p.roots.filter((id) => ids.has(id)).map((id) => relRow(p.repo, id, {}));
    await copyRows(conn, work, "CONTAINS", roots, ", from='CodeRepo', to='CodeNode'");
  }

  async close(): Promise<void> {
    for (const repo of [...this.readers.keys()]) await this.serialized(repo, () => this.drop(repo));
  }
}

export function openLadybugStore(dir: string): GraphStore {
  if (!isAbsolute(dir)) throw new Error(`LadybugDB directory must be absolute, got "${dir}"`);
  return new LadybugStore(dir);
}
