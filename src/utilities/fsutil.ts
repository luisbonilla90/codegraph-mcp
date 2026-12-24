import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

// Generic filesystem helpers: an exclusive lock file and atomic file writes.

export const LOCK_STALE_MS = 15 * 60 * 1000;
export const LOCK_WAIT_MS = 20 * 60 * 1000;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const exitCleanups = new Set<() => void>();
let exitHooked = false;

function runExitCleanups(): void {
  for (const cleanup of exitCleanups) {
    try {
      cleanup();
    } catch {
      // best effort: the others must still run
    }
  }
}

/**
 * Runs the synchronous `cleanup` if the process exits (`process.exit` skips pending `finally` blocks)
 * before the returned function unregisters it.
 */
export function onExit(cleanup: () => void): () => void {
  if (!exitHooked) process.once("exit", runExitCleanups);
  exitHooked = true;
  exitCleanups.add(cleanup);
  return () => {
    exitCleanups.delete(cleanup);
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` holding an exclusive lock file. Stale locks (dead pid or too old) are broken. The lock
 * holds a unique token (`<pid>:<hex>`), is released (also on process exit) only while it still holds
 * ours, and has its mtime refreshed every `heartbeatMs` so a live holder is never judged too old.
 */
export async function withLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
  onWait?: (ms: number) => void,
  heartbeatMs = LOCK_STALE_MS / 3,
): Promise<T> {
  const t0 = Date.now();
  const deadline = t0 + waitMs;
  let waited = false;
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, token);
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let stale = false;
      try {
        const pid = Number.parseInt(readFileSync(lockPath, "utf-8"), 10); // `<pid>:<hex>` or legacy `<pid>`
        const age = Date.now() - statSync(lockPath).mtimeMs;
        stale = age > LOCK_STALE_MS || (pid > 0 && pid !== process.pid && !pidAlive(pid));
      } catch {
        continue; // lock vanished between open and read: retry
      }
      if (stale) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for index lock ${lockPath}`);
      waited = true;
      await sleep(150);
    }
  }
  if (waited && onWait) onWait(Date.now() - t0);
  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {
      // lock removed by someone else: nothing to keep fresh
    }
  }, heartbeatMs);
  beat.unref();
  const release = () => {
    try {
      if (readFileSync(lockPath, "utf-8") === token) rmSync(lockPath, { force: true });
    } catch {
      // already gone
    }
  };
  const unregister = onExit(release);
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    release();
    unregister();
  }
}

/** Writes `data` to `target` atomically (temp file + rename) with mode 0600. */
export function writeFileAtomic(target: string, data: string): void {
  const tmp = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}
