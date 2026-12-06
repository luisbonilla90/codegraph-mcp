import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

export const LOG_LEVELS = ["debug", "info", "warn", "error", "off"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  readonly level: LogLevel;
  event(level: Exclude<LogLevel, "off">, event: string, fields?: LogFields): void;
  close(): void;
}

export const NOOP_LOGGER: Logger = { level: "off", event() {}, close() {} };

export type FileLoggerOptions = {
  dir: string;
  level: LogLevel;
  repo: string;
  pid?: number;
  now?: () => Date;
  warn?: (line: string) => void;
  maxBytes?: number;
  retentionDays?: number;
};

const MAX_LINE_BYTES = 4000;
const DAY_MS = 86_400_000;
const LOG_NAME = /^codegraph-(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.jsonl$/;
const HEADER_KEYS = new Set(["ts", "level", "event", "repo", "pid"]);

function defaultWarn(line: string): void {
  process.stderr.write(`${line}\n`);
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Never log a query: only a short hash (to correlate repeats) and its length. */
export function hashQuery(q: string): { hash: string; length: number } {
  return { hash: createHash("sha256").update(q).digest("hex").slice(0, 12), length: q.length };
}

export function errorFields(e: unknown): { message: string; stack?: string } {
  if (!(e instanceof Error)) return { message: String(e).slice(0, 500) };
  const out: { message: string; stack?: string } = { message: e.message.slice(0, 500) };
  if (typeof e.stack === "string") out.stack = e.stack.slice(0, 2000);
  return out;
}

/**
 * Append-only JSONL logger, one file per UTC day (rolled by size). Never throws: the first filesystem
 * error emits one warning line and disables logging for good. No module-level state.
 */
export function createFileLogger(o: FileLoggerOptions): Logger {
  const rank = LOG_LEVELS.indexOf(o.level);
  if (o.level === "off") return { level: "off", event() {}, close() {} };
  const { dir, repo, pid = process.pid, now = () => new Date(), warn = defaultWarn } = o;
  const { maxBytes = 50 * 1024 * 1024, retentionDays = 14 } = o;
  const repoName = repo.slice(0, 200);
  let disabled = false;
  let fd: number | undefined;
  let day = "";
  let index = 0;
  let bytes = 0;

  const closeFd = (): void => {
    if (fd === undefined) return;
    try {
      fs.closeSync(fd);
    } catch {
      // nothing useful to do
    }
    fd = undefined;
  };

  const fail = (e: unknown): void => {
    disabled = true;
    closeFd();
    try {
      warn(`codegraph: file logging disabled: ${errorFields(e).message}`);
    } catch {
      // the logger must never throw
    }
  };

  const open = (forDay: string, i: number): void => {
    const name = `codegraph-${forDay}${i === 0 ? "" : `.${i}`}.jsonl`;
    const f = fs.openSync(
      join(dir, name),
      fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    const st = fs.fstatSync(f);
    if (st.uid !== (process.getuid as () => number)() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      fs.closeSync(f);
      throw new Error(`refusing unsafe log file ${name} (must be owned by us, mode 0600, single link)`);
    }
    const size = st.size;
    if (size >= maxBytes) {
      fs.closeSync(f);
      open(forDay, i + 1);
      return;
    }
    fd = f;
    day = forDay;
    index = i;
    bytes = size;
  };

  const prune = (cutoff: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const m = LOG_NAME.exec(name);
      if (m && m[1] < cutoff) fs.rmSync(join(dir, name), { force: true });
    }
  };

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    prune(utcDay(new Date(now().getTime() - retentionDays * DAY_MS)));
  } catch (e) {
    fail(e);
  }

  return {
    level: o.level,
    event(level, event, fields = {}) {
      if (disabled || LOG_LEVELS.indexOf(level) < rank) return;
      try {
        const at = now();
        const rec: Record<string, unknown> = { ts: at.toISOString(), level, event, repo: repoName, pid };
        for (const [k, v] of Object.entries(fields)) if (!HEADER_KEYS.has(k)) rec[k] = v;
        let line = JSON.stringify(rec);
        if (Buffer.byteLength(line) + 1 > MAX_LINE_BYTES) {
          line = JSON.stringify({ ts: rec.ts, level, event, repo: repoName, pid, truncated: true });
        }
        const data = Buffer.from(`${line}\n`);
        const today = utcDay(at);
        if (fd === undefined || today !== day) {
          closeFd();
          open(today, 0);
        } else {
          // Other processes may have appended since our last write: roll on the real size.
          bytes = fs.fstatSync(fd).size;
          if (bytes > 0 && bytes + data.length > maxBytes) {
            closeFd();
            open(day, index + 1);
          }
        }
        fs.writeSync(fd as number, data);
        bytes += data.length;
      } catch (e) {
        fail(e);
      }
    },
    close() {
      disabled = true;
      closeFd();
    },
  };
}

/** Logs one event; a logger that throws must never change what a tool or a sync does. */
export function logEvent(logger: Logger, level: Exclude<LogLevel, "off">, event: string, fields?: LogFields): void {
  try {
    logger.event(level, event, fields);
  } catch {
    // logging is best effort
  }
}
