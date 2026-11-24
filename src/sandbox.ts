import { realpathSync } from "node:fs";

/** Quotes a string as an SBPL (Scheme-like sandbox profile) string literal. */
export function sbplString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * macOS sandbox profile: everything allowed except network (fully denied) and file
 * writes (only `writableDir` and /dev/null). The kernel checks writes against the
 * resolved path, so the directory is canonicalized (e.g. /var -> /private/var).
 */
export function sandboxProfile(writableDir: string): string {
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* (subpath ${sbplString(realpathSync(writableDir))}) (literal "/dev/null"))`,
  ].join("\n");
}
