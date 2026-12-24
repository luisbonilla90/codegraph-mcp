// Lock file: serialization, stale locks, timeouts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { withLock } from "../src/utilities/fsutil.ts";
import { ROOT, tempDir, writeFiles } from "./helpers.ts";

describe("withLock", () => {
  test("serializes holders and breaks stale locks of dead processes", async (t) => {
    const dir = tempDir(t);
    const lock = join(dir, "x.lock");
    const order: string[] = [];
    await Promise.all([
      withLock(lock, async () => {
        order.push("a1");
        await new Promise((r) => setTimeout(r, 50));
        order.push("a2");
      }),
      withLock(lock, async () => {
        order.push("b1");
      }),
    ]);
    assert.ok(order.join() === "a1,a2,b1" || order.join() === "b1,a1,a2");
    writeFiles(dir, { "x.lock": "999999999" });
    assert.equal(await withLock(lock, async () => "ok"), "ok");
  });

  test("times out when the lock is held by a live process", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    writeFiles(join(lock, ".."), { "x.lock": String(process.ppid) });
    await assert.rejects(
      withLock(lock, async () => 1, 300),
      /timed out waiting for index lock/,
    );
  });

  test("writes a <pid>:<hex> token and removes its own lock on release", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    await withLock(lock, async () => {
      assert.match(readFileSync(lock, "utf-8"), new RegExp(`^${process.pid}:[0-9a-f]+$`));
    });
    assert.equal(existsSync(lock), false);
  });

  test("release does not delete a lock that now holds another token", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    await withLock(lock, async () => {
      writeFileSync(lock, `${process.ppid}:foreign`);
    });
    assert.equal(readFileSync(lock, "utf-8"), `${process.ppid}:foreign`);
  });

  test("release tolerates a lock that vanished while held", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    await withLock(
      lock,
      async () => {
        rmSync(lock);
        await new Promise((r) => setTimeout(r, 60)); // let a heartbeat hit the missing file
      },
      1000,
      undefined,
      20,
    );
    assert.equal(existsSync(lock), false);
  });

  test("heartbeat keeps a long-held lock fresh so it is not judged stale by age", async (t) => {
    const lock = join(tempDir(t), "x.lock");
    await withLock(
      lock,
      async () => {
        const old = new Date(Date.now() - 60 * 60 * 1000);
        utimesSync(lock, old, old);
        await new Promise((r) => setTimeout(r, 100));
        assert.ok(Date.now() - statSync(lock).mtimeMs < 1000);
      },
      1000,
      undefined,
      20,
    );
  });

  test("an old lock held by a live process is still broken by age, and the legacy pid-only format is understood", async (t) => {
    const dir = tempDir(t);
    const lock = join(dir, "x.lock");
    writeFileSync(lock, String(process.ppid));
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lock, old, old);
    assert.equal(await withLock(lock, async () => "ok", 300), "ok");
    writeFileSync(lock, "999999999:abcd"); // dead pid in token form
    assert.equal(await withLock(lock, async () => "ok", 300), "ok");
  });
});

/** Runs `body` in a child process (only there can it exit) with fsutil's helpers and `lock` in scope. */
function runAndExit(lock: string, body: string): void {
  const script = `
    import { existsSync, writeFileSync, readFileSync } from "node:fs";
    import { onExit, withLock } from ${JSON.stringify(pathToFileURL(join(ROOT, "src", "utilities", "fsutil.ts")).href)};
    const lock = ${JSON.stringify(lock)};
    ${body}
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8", timeout: 10_000 });
  assert.equal(r.status, 7, r.stderr);
}

describe("process exit", () => {
  test("releases a held lock", (t) => {
    const lock = join(tempDir(t), "x.lock");
    runAndExit(lock, "await withLock(lock, async () => process.exit(existsSync(lock) ? 7 : 1));");
    assert.equal(existsSync(lock), false);
  });

  test("does not delete a lock that now holds another token", (t) => {
    const lock = join(tempDir(t), "x.lock");
    runAndExit(lock, `await withLock(lock, async () => { writeFileSync(lock, "1:foreign"); process.exit(7); });`);
    assert.equal(readFileSync(lock, "utf-8"), "1:foreign");
  });

  test("leaves nothing registered for a finished lock", (t) => {
    const lock = join(tempDir(t), "x.lock");
    // A release still registered would delete the file again, since it holds the old token.
    runAndExit(
      lock,
      `const token = await withLock(lock, async () => readFileSync(lock, "utf-8"));
      writeFileSync(lock, token);
      process.exit(7);`,
    );
    assert.equal(existsSync(lock), true);
  });

  test("runs every registered cleanup despite errors, and none that was unregistered", (t) => {
    const dir = tempDir(t);
    const [kept, dropped] = [join(dir, "kept"), join(dir, "dropped")];
    runAndExit(
      join(dir, "x.lock"),
      `onExit(() => { throw new Error("boom"); });
      onExit(() => writeFileSync(${JSON.stringify(kept)}, ""));
      onExit(() => writeFileSync(${JSON.stringify(dropped)}, ""))();
      process.exit(7);`,
    );
    assert.deepEqual([existsSync(kept), existsSync(dropped)], [true, false]);
  });
});
