import { walkSources } from "../../access/repository/walk.ts";
import type { BuiltinGraph } from "../../contracts/graph.ts";
import type { IndexFs, Skipped, SourceFile } from "../../contracts/repository.ts";
import { GraphBuilder, MayCallCandidates } from "./index-common.ts";
import { indexPython, initPython, isPythonPath } from "./py-indexer.ts";
import type { TsContext } from "./ts-indexer/context.ts";
import { addFiles, discoverEntities } from "./ts-indexer/discover.ts";
import { collectEdges, markExports } from "./ts-indexer/edges.ts";
import { createTsProgram } from "./ts-indexer/program.ts";
import { STANDARD_NAMES } from "./ts-indexer/standard-names.ts";

// Builtin indexer: TypeScript compiler API over JS/TS sources. Runs in-process, reads
// files only (never executes repo code, no network), resolves calls/references through
// the type checker (so homonyms in different files, aliases, barrels, `this.m()` and
// `super` resolve to the right declaration) and emits the same {path, nodes, links}
// shape the MCP tools already read, without any source code.
//
// Passes: files -> entities (ts-indexer/discover) -> exported flags and edges (ts-indexer/edges)
// -> assembly (index-common: link dedup, sorting, fan-in/out). Language-agnostic parts live in
// index-common.ts so another language indexer can reuse them.

// Bump also when the entity fingerprints, or the way the bundled parsers shape the tree, change.
export const GENERATOR = "codegraph-builtin/10";

export { isTestEntry, isTestPath, stableId } from "./index-common.ts";
export { cyclomatic } from "./ts-indexer/metrics.ts";
export { packageName } from "./ts-indexer/program.ts";

export type IndexInput = { files: SourceFile[]; skipped: Skipped[]; fs?: IndexFs };

/** Loads the Python grammar (once per process) when the input has a `.py` file; no-op otherwise. */
export async function prepareIndex(input: IndexInput): Promise<void> {
  if (input.files.some((f) => isPythonPath(f.rel))) await initPython();
}

export function buildIndex(root: string, repoId: string): BuiltinGraph {
  return buildIndexFrom(root, repoId, walkSources(root));
}

/** Like buildIndex, but initialises the Python grammar first when the repo has `.py` files. */
export async function buildIndexAsync(root: string, repoId: string): Promise<BuiltinGraph> {
  const input = walkSources(root);
  await prepareIndex(input);
  return buildIndexFrom(root, repoId, input);
}

export function buildIndexFrom(root: string, repoId: string, input: IndexInput): BuiltinGraph {
  const t0 = Date.now();
  const { skipped, fs } = input;
  const files = input.files.filter((f) => !isPythonPath(f.rel));
  const pyFiles = input.files.filter((f) => isPythonPath(f.rel));
  const ctx: TsContext = {
    ...createTsProgram(root, files, fs),
    repoId,
    builder: new GraphBuilder(root, repoId, skipped, t0),
    declToId: new Map(),
    ownerOf: new Map(),
    files: [],
    members: new MayCallCandidates(STANDARD_NAMES),
  };
  addFiles(ctx, files);
  discoverEntities(ctx);
  markExports(ctx);
  collectEdges(ctx);
  if (pyFiles.length > 0) indexPython(ctx.builder, pyFiles, fs && ((p) => fs.readFile(p)));
  return ctx.builder.finish(GENERATOR);
}
