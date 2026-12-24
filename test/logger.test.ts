import assert from "node:assert/strict";
import fs, {
  chmodSync,
  linkSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, mock, test } from "node:test";
import {
  LOG_LEVELS,
  type LogFields,
  NOOP_LOGGER,
  createFileLogger,
  errorFields,
  hashQuery,
} from "../src/utilities/logger.ts";
import { tempDir } from "./helpers.ts";

const T0 = new Date("2026-03-10T12:00:00.000Z");

function lines(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("NOOP_LOGGER", () => {
  test("is off and inert", () => {
    assert.equal(NOOP_LOGGER.level, "off");
    NOOP_LOGGER.event("error", "x", { a: 1 });
    NOOP_LOGGER.close();
    assert.deepEqual(LOG_LEVELS, ["debug", "info", "warn", "error", "off"]);
  });
});

describe("createFileLogger", () => {
  test("writes one JSON line with ordered header keys and omits undefined fields", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "debug", repo: "r", pid: 42, now: () => T0 });
    log.event("info", "tool.call", { tool: "impact", n: 3, ok: true, none: null, skip: undefined });
    log.close();
    const file = join(dir, "codegraph-2026-03-10.jsonl");
    const text = readFileSync(file, "utf8");
    assert.equal(
      text,
      '{"ts":"2026-03-10T12:00:00.000Z","level":"info","event":"tool.call","repo":"r","pid":42,"tool":"impact","n":3,"ok":true,"none":null}\n',
    );
    assert.equal(log.level, "debug");
  });

  test("defaults pid and clock; reserved field names cannot override the header", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "info", repo: "r" });
    log.event("info", "e", { ts: "x", pid: 1, level: "z", event: "q", repo: "w", keep: "k" });
    log.close();
    const [rec] = lines(join(dir, readdirSync(dir)[0]));
    assert.equal(rec.pid, process.pid);
    assert.equal(rec.event, "e");
    assert.equal(rec.repo, "r");
    assert.equal(rec.level, "info");
    assert.equal(rec.keep, "k");
    assert.notEqual(rec.ts, "x");
  });

  test("level filtering", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "warn", repo: "r", now: () => T0 });
    log.event("debug", "d");
    log.event("info", "i");
    log.event("warn", "w");
    log.event("error", "e");
    log.close();
    const got = lines(join(dir, "codegraph-2026-03-10.jsonl")).map((r) => r.event);
    assert.deepEqual(got, ["w", "e"]);
  });

  test("level off touches nothing on disk", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "off", repo: "r" });
    log.event("error", "x");
    log.close();
    assert.equal(log.level, "off");
    assert.equal(existsSync(dir), false);
  });

  test("file mode 0600, new dir mode 0700, existing dir not chmodded", (t) => {
    const base = tempDir(t);
    const fresh = join(base, "a", "logs");
    const l1 = createFileLogger({ dir: fresh, level: "info", repo: "r", now: () => T0 });
    l1.event("info", "x");
    l1.close();
    assert.equal(statSync(fresh).mode & 0o777, 0o700 & ~process.umask());
    assert.equal(statSync(join(fresh, "codegraph-2026-03-10.jsonl")).mode & 0o777, 0o600);

    const existing = join(base, "existing");
    mkdirSync(existing, { mode: 0o755 });
    chmodSync(existing, 0o755);
    const l2 = createFileLogger({ dir: existing, level: "info", repo: "r", now: () => T0 });
    l2.event("info", "x");
    l2.close();
    assert.equal(statSync(existing).mode & 0o777, 0o755);
  });

  test("appends to an existing file across loggers; loggers share no state", (t) => {
    const dir = join(tempDir(t), "logs");
    const a = createFileLogger({ dir, level: "info", repo: "A", now: () => T0 });
    const b = createFileLogger({ dir, level: "error", repo: "B", now: () => T0 });
    a.event("info", "a1");
    b.event("info", "filtered");
    b.event("error", "b1");
    a.close();
    a.event("info", "after-close");
    b.close();
    b.event("error", "after-close");
    const recs = lines(join(dir, "codegraph-2026-03-10.jsonl"));
    assert.deepEqual(
      recs.map((r) => [r.repo, r.event]),
      [
        ["A", "a1"],
        ["B", "b1"],
      ],
    );
  });

  test("rolls to a new file on the UTC day change", (t) => {
    const dir = join(tempDir(t), "logs");
    let now = new Date("2026-03-10T23:59:59.000Z");
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => now });
    log.event("info", "one");
    now = new Date("2026-03-11T00:00:01.000Z");
    log.event("info", "two");
    log.close();
    assert.deepEqual(readdirSync(dir).sort(), ["codegraph-2026-03-10.jsonl", "codegraph-2026-03-11.jsonl"]);
  });

  test("rolls by size to .N files, also when the file already exists full", (t) => {
    const dir = join(tempDir(t), "logs");
    mkdirSync(dir);
    writeFileSync(join(dir, "codegraph-2026-03-10.jsonl"), "x".repeat(500), { mode: 0o600 });
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0, maxBytes: 150 });
    log.event("info", "first");
    log.event("info", "second");
    log.event("info", "third");
    log.close();
    const names = readdirSync(dir).sort();
    assert.deepEqual(names, [
      "codegraph-2026-03-10.1.jsonl",
      "codegraph-2026-03-10.2.jsonl",
      "codegraph-2026-03-10.3.jsonl",
      "codegraph-2026-03-10.jsonl",
    ]);
    assert.equal(lines(join(dir, "codegraph-2026-03-10.1.jsonl"))[0].event, "first");
    assert.equal(lines(join(dir, "codegraph-2026-03-10.3.jsonl"))[0].event, "third");
  });

  test("caps a line at 4000 bytes keeping valid JSON", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0 });
    log.event("info", "big", { blob: "y".repeat(5000) });
    log.close();
    const raw = readFileSync(join(dir, "codegraph-2026-03-10.jsonl"), "utf8");
    assert.ok(Buffer.byteLength(raw) <= 4000);
    const [rec] = lines(join(dir, "codegraph-2026-03-10.jsonl"));
    assert.equal(rec.truncated, true);
    assert.equal(rec.blob, undefined);
  });

  test("retention deletes only matching old log files, by the date in the name", (t) => {
    const dir = join(tempDir(t), "logs");
    mkdirSync(dir);
    const old = ["codegraph-2026-02-01.jsonl", "codegraph-2026-02-01.3.jsonl"];
    const keep = [
      "codegraph-2026-03-01.jsonl", // 9 days old
      "codegraph-2026-02-24.jsonl", // exactly 14 days old
      "notes.txt",
      "codegraph-2026-02-01.log",
      "codegraph-2026-02-01.jsonl.bak",
      "xcodegraph-2026-02-01.jsonl",
    ];
    for (const n of [...old, ...keep]) writeFileSync(join(dir, n), "{}\n");
    createFileLogger({ dir, level: "info", repo: "r", now: () => T0 }).close();
    assert.deepEqual(readdirSync(dir).sort(), [...keep].sort());
  });

  test("retentionDays is configurable", (t) => {
    const dir = join(tempDir(t), "logs");
    mkdirSync(dir);
    writeFileSync(join(dir, "codegraph-2026-03-08.jsonl"), "");
    writeFileSync(join(dir, "codegraph-2026-03-09.jsonl"), "");
    createFileLogger({ dir, level: "info", repo: "r", now: () => T0, retentionDays: 1 }).close();
    assert.deepEqual(readdirSync(dir), ["codegraph-2026-03-09.jsonl"]);
  });

  test("unwritable dir: one warning, no throw, stays disabled", (t) => {
    const base = tempDir(t);
    const file = join(base, "afile");
    writeFileSync(file, "");
    const warnings: string[] = [];
    const log = createFileLogger({
      dir: join(file, "logs"), // parent is a file: mkdir fails
      level: "info",
      repo: "r",
      warn: (l) => warnings.push(l),
    });
    log.event("info", "a");
    log.event("error", "b");
    log.close();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /file logging disabled/);
  });

  test("write failure after start disables logging with a single warning", (t) => {
    const dir = join(tempDir(t), "logs");
    const warnings: string[] = [];
    let now = T0;
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => now, warn: (l) => warnings.push(l) });
    log.event("info", "ok");
    now = new Date("2026-03-11T00:00:00.000Z");
    // The next day's file is a directory: open fails.
    mkdirSync(join(dir, "codegraph-2026-03-11.jsonl"));
    log.event("info", "boom");
    log.event("info", "ignored");
    now = T0;
    log.event("info", "ignored too");
    log.close();
    assert.equal(warnings.length, 1);
    assert.equal(lines(join(dir, "codegraph-2026-03-10.jsonl")).length, 1);
  });

  test("a symlinked log file is refused (O_NOFOLLOW)", (t) => {
    const base = tempDir(t);
    const dir = join(base, "logs");
    mkdirSync(dir);
    const victim = join(base, "victim");
    writeFileSync(victim, "keep");
    symlinkSync(victim, join(dir, "codegraph-2026-03-10.jsonl"));
    const warnings: string[] = [];
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0, warn: (l) => warnings.push(l) });
    log.event("info", "x");
    log.close();
    assert.equal(readFileSync(victim, "utf8"), "keep");
    assert.equal(warnings.length, 1);
  });

  test("a hardlinked log file is refused", (t) => {
    const base = tempDir(t);
    const dir = join(base, "logs");
    mkdirSync(dir);
    const other = join(base, "other");
    writeFileSync(other, "keep", { mode: 0o600 });
    linkSync(other, join(dir, "codegraph-2026-03-10.jsonl"));
    const warnings: string[] = [];
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0, warn: (l) => warnings.push(l) });
    log.event("info", "x");
    log.close();
    assert.equal(readFileSync(other, "utf8"), "keep");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unsafe log file/);
  });

  test("a log file readable by group/other is refused", (t) => {
    const dir = join(tempDir(t), "logs");
    mkdirSync(dir);
    const file = join(dir, "codegraph-2026-03-10.jsonl");
    writeFileSync(file, "keep");
    chmodSync(file, 0o644);
    const warnings: string[] = [];
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0, warn: (l) => warnings.push(l) });
    log.event("info", "x");
    log.event("info", "y");
    log.close();
    assert.equal(readFileSync(file, "utf8"), "keep");
    assert.equal(warnings.length, 1);
  });

  test("the size roll uses the real file size, so appends by other processes are counted", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0, maxBytes: 600 });
    log.event("info", "a");
    fs.appendFileSync(join(dir, "codegraph-2026-03-10.jsonl"), "x".repeat(550));
    log.event("info", "b");
    log.close();
    assert.equal(lines(join(dir, "codegraph-2026-03-10.1.jsonl")).length, 1);
  });

  test("a throwing warn callback does not escape", (t) => {
    const base = tempDir(t);
    writeFileSync(join(base, "f"), "");
    const log = createFileLogger({
      dir: join(base, "f", "x"),
      level: "info",
      repo: "r",
      warn: () => {
        throw new Error("nope");
      },
    });
    assert.doesNotThrow(() => {
      log.event("info", "x");
      log.close();
    });
  });

  test("default warn writes one line to stderr", (t) => {
    const base = tempDir(t);
    writeFileSync(join(base, "f"), "");
    const seen: string[] = [];
    const orig = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      seen.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      createFileLogger({ dir: join(base, "f", "x"), level: "info", repo: "r" }).close();
    } finally {
      process.stderr.write = orig;
    }
    assert.equal(seen.length, 1);
    assert.match(seen[0], /^codegraph: file logging disabled: .*\n$/);
  });

  test("close is idempotent", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0 });
    log.close();
    log.event("info", "x");
    log.close();
    assert.equal(readdirSync(dir).length, 0);
  });

  test("a failing close of the fd is swallowed", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "info", repo: "r", now: () => T0 });
    log.event("info", "x");
    const m = mock.method(fs, "closeSync", () => {
      throw new Error("EIO");
    });
    t.after(() => m.mock.restore());
    log.close();
    assert.equal(m.mock.callCount(), 1);
  });

  test("long repo names are shortened", (t) => {
    const dir = join(tempDir(t), "logs");
    const log = createFileLogger({ dir, level: "info", repo: "r".repeat(500), now: () => T0 });
    const fields: LogFields = {};
    log.event("info", "x", fields);
    log.close();
    const [rec] = lines(join(dir, "codegraph-2026-03-10.jsonl"));
    assert.equal((rec.repo as string).length, 200);
  });
});

describe("hashQuery", () => {
  test("12 hex chars of sha256 plus length; stable and distinct", () => {
    const h = hashQuery("MATCH (n) RETURN n");
    assert.match(h.hash, /^[0-9a-f]{12}$/);
    assert.equal(h.length, 18);
    assert.deepEqual(hashQuery("MATCH (n) RETURN n"), h);
    assert.notEqual(hashQuery("MATCH (m) RETURN m").hash, h.hash);
    assert.equal(hashQuery("").hash, "e3b0c44298fc");
  });
});

describe("errorFields", () => {
  test("truncates message to 500 and stack to 2000", () => {
    const e = new Error("m".repeat(900));
    e.stack = "s".repeat(5000);
    const f = errorFields(e);
    assert.equal(f.message.length, 500);
    assert.equal(f.stack?.length, 2000);
  });
  test("keeps short values and omits a missing stack", () => {
    const e = new Error("short");
    assert.equal(errorFields(e).message, "short");
    assert.ok(typeof errorFields(e).stack === "string");
    e.stack = undefined;
    assert.deepEqual(errorFields(e), { message: "short" });
  });
  test("non-Error values are stringified and truncated", () => {
    assert.deepEqual(errorFields("plain"), { message: "plain" });
    assert.equal(errorFields("z".repeat(800)).message.length, 500);
    assert.deepEqual(errorFields(null), { message: "null" });
  });
});
