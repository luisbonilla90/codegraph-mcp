import type { Skipped } from "./repository.ts";

// Graph format of the JSON index (only the fields used here).
export type GraphNode = {
  id: string;
  name?: string;
  type?: string;
  file_id?: string;
  parent_id?: string;
  path?: string;
  data?: { children?: string[]; start?: number; end?: number; [key: string]: unknown };
};
export type GraphLink = { source_id: string; target_id: string; type?: string; data?: unknown };
export type Graph = { nodes: GraphNode[]; links: GraphLink[] };

/**
 * Why a method gets no MayCall link although an unresolved call used its name: the name is one of the
 * standard library (Python dunders included), or too many methods share it. Absent: no call was skipped.
 */
export type InferenceSkip = "common-name" | "many-candidates";

export type Entity = { name: string; type?: string; start?: number; end?: number };
export type EntityRef = Entity & { file?: string };
export type Relationship = { type?: string; source: EntityRef; target: EntityRef; data?: unknown };

export type EntityKind = "Function" | "Method" | "Class" | "Interface" | "Type" | "Enum" | "Namespace";
export type LinkKind = "Call" | "Reference" | "Inheritance" | "Implementation" | "Override" | "Import" | "MayCall";

export type IndexStats = {
  files: number;
  entities: number;
  links: Record<LinkKind, number>;
  /** Call sites whose callee could not be resolved to any declaration. */
  unresolvedCalls: number;
  /** Call sites resolved to declarations outside the indexed sources (libraries, builtins). */
  externalCalls: number;
  /** Relative imports that did not resolve to an indexed file. */
  unresolvedImports: number;
  syntaxErrors: { file: string; message: string }[];
  skipped: Skipped[];
  ms: number;
};

export type BuiltinGraph = Graph & { path: string; repo: string; generator: string; stats: IndexStats };
