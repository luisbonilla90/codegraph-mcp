import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";

/**
 * Refuses to run anything that is not exactly the pinned binary: it must exist, be a
 * regular file, not be group/world-writable, and match the expected SHA-256.
 */
export function verifyBinary(binaryPath: string, expectedSha256: string): void {
  if (!existsSync(binaryPath)) {
    throw new Error(
      `graph binary not found at ${binaryPath}. Install it once with scripts/install-binary.sh (no runtime downloads).`,
    );
  }
  const st = statSync(binaryPath);
  if (!st.isFile()) throw new Error(`${binaryPath} is not a regular file`);
  if (st.mode & 0o022) {
    throw new Error(`${binaryPath} is group/world-writable; refusing to run (chmod 755 it).`);
  }
  const actual = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(`graph binary SHA-256 mismatch. expected ${expectedSha256}, got ${actual}. Refusing to run.`);
  }
}
