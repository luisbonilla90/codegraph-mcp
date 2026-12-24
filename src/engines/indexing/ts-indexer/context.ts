import type ts from "typescript";
import type { SourceFile } from "../../../contracts/repository.ts";
import type { GraphBuilder } from "../index-common.ts";
import type { TsProgram } from "./program.ts";

/** One indexed source file as seen by the passes. */
export type FileCtx = { file: SourceFile; sf: ts.SourceFile; id: string; external: Set<string> };

/** State shared by the indexing passes, passed explicitly. */
export type TsContext = TsProgram & {
  repoId: string;
  builder: GraphBuilder;
  /** Declaration node → entity id (filled by pass 1). */
  declToId: Map<ts.Node, string>;
  /** Entity-declaring node → entity id (filled by pass 1). */
  ownerOf: Map<ts.Node, string>;
  files: FileCtx[];
  /** Method name → ids of the members with it outside test files (filled by pass 1): MayCall candidates. */
  members: Map<string, string[]>;
};
