import { type BuiltinGraph, GraphBuilder } from "./index-common.ts";
import type { TsContext } from "./ts-indexer/context.ts";
import { addFiles, discoverEntities } from "./ts-indexer/discover.ts";
import { collectEdges, markExports } from "./ts-indexer/edges.ts";
import { type IndexFs, createTsProgram } from "./ts-indexer/program.ts";
import { type Skipped, type SourceFile, walkSources } from "./walk.ts";

// Builtin indexer: TypeScript compiler API over JS/TS sources. Runs in-process, reads
// files only (never executes repo code, no network), resolves calls/references through
// the type checker (so homonyms in different files, aliases, barrels, `this.m()` and
// `super` resolve to the right declaration) and emits the same {path, nodes, links}
// shape the MCP tools already read, without any source code.
//
// Passes: files -> entities (ts-indexer/discover) -> exported flags and edges (ts-indexer/edges)
// -> assembly (index-common: link dedup, sorting, fan-in/out). Language-agnostic parts live in
// index-common.ts so another language indexer can reuse them.

export const GENERATOR = "codegraph-builtin/2";

export type { BuiltinGraph, EntityKind, IndexStats, LinkKind } from "./index-common.ts";
export { isTestEntry, isTestPath, stableId } from "./index-common.ts";
export { cyclomatic } from "./ts-indexer/metrics.ts";
export { type IndexFs, packageName } from "./ts-indexer/program.ts";

export type IndexInput = { files: SourceFile[]; skipped: Skipped[]; fs?: IndexFs };

export function buildIndex(root: string, repoId: string): BuiltinGraph {
  return buildIndexFrom(root, repoId, walkSources(root));
}

export function buildIndexFrom(root: string, repoId: string, input: IndexInput): BuiltinGraph {
  const t0 = Date.now();
  const { files, skipped, fs } = input;
  const ctx: TsContext = {
    ...createTsProgram(root, files, fs),
    repoId,
    builder: new GraphBuilder(root, repoId, skipped, t0),
    declToId: new Map(),
    ownerOf: new Map(),
    files: [],
  };
  addFiles(ctx, files);
  discoverEntities(ctx);
  markExports(ctx);
  collectEdges(ctx);
  return ctx.builder.finish(GENERATOR);
}
