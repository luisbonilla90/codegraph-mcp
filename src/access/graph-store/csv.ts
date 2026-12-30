import { closeSync, openSync, writeFileSync } from "node:fs";

// The CSV files the graph store is bulk-loaded from. They hold what the graph holds (names, paths,
// hashes, never source code), live in the store's private build directory and are written in chunks.

const CHUNK_CHARS = 1024 * 1024;

/** COPY options matching csvField: every value is quoted, quotes are doubled, records may span lines. */
export const CSV_OPTIONS = `HEADER=FALSE, PARALLEL=FALSE, AUTO_DETECT=FALSE, QUOTE='"', ESCAPE='"'`;

/** One field: quoted is a value (the empty string included), nothing at all is null. */
export function csvField(v: unknown): string {
  if (v === null || v === undefined) return "";
  // Lists do not survive CSV (the engine keeps the quotes as text): they are set after the load.
  if (typeof v === "object") throw new TypeError("a list cannot be written to a CSV load file");
  return `"${String(v).replace(/"/g, '""')}"`;
}

/**
 * `path` as the file argument of COPY: a string literal holding a glob pattern, so pattern
 * characters are bracketed to match only themselves and the literal is escaped.
 */
export function pathLiteral(path: string): string {
  const pattern = path.replace(/[[*?{]/g, "[$&]");
  return `'${pattern.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

const writeError = (e: unknown): Error =>
  new Error(`Could not write the graph load file (${(e as NodeJS.ErrnoException).code ?? "unknown error"})`);

/** Writes `rows` to the new file `path` (mode 0600, never an existing one); returns how many. */
export function writeCsv(path: string, rows: Iterable<unknown[]>): number {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    throw writeError(e);
  }
  let count = 0;
  let chunk = "";
  const flush = () => {
    try {
      writeFileSync(fd, chunk);
    } catch (e) {
      throw writeError(e);
    }
    chunk = "";
  };
  try {
    for (const row of rows) {
      chunk += `${row.map(csvField).join(",")}\n`;
      count++;
      if (chunk.length >= CHUNK_CHARS) flush();
    }
    flush();
  } finally {
    closeSync(fd);
  }
  return count;
}
