import { UsageError } from "../contracts/errors.ts";
import { type Config, absolute, resolveConfig } from "../utilities/config.ts";

export const USAGE = [
  "Usage: codegraph-mcp <directory>",
  "       codegraph-mcp --index-only <directory> [<output.json>]",
  "       codegraph-mcp --sync <directory>",
].join("\n");

export type Cli =
  | { mode: "server"; config: Config }
  /** `output` absent = the repo's own index. */
  | { mode: "index-only"; config: Config; output?: string }
  | { mode: "sync"; config: Config };

export function parseCli(argv: readonly string[], env: Record<string, string | undefined>, homedir: string): Cli {
  if (argv[0] === "--index-only") {
    if (argv.length !== 2 && argv.length !== 3) throw new UsageError(USAGE);
    const config = resolveConfig(argv[1], env, homedir);
    const output = argv.length === 3 ? { output: absolute(argv[2], homedir) } : {};
    return { mode: "index-only", config, ...output };
  }
  if (argv[0] === "--sync") {
    if (argv.length !== 2) throw new UsageError(USAGE);
    return { mode: "sync", config: resolveConfig(argv[1], env, homedir) };
  }
  if (argv.length !== 1 || argv[0].startsWith("--")) throw new UsageError(USAGE);
  return { mode: "server", config: resolveConfig(argv[0], env, homedir) };
}
