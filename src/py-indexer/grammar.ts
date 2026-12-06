import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Language, Parser } from "web-tree-sitter";

// Loads the tree-sitter runtime and the Python grammar (both WASM, from disk, no network). Next to
// this module (dist/) first; from src/ (tests) the files come from node_modules.

function wasmPath(name: string, pkgSpecifier: string): string {
  const local = fileURLToPath(new URL(`./${name}`, import.meta.url));
  if (existsSync(local)) return local;
  return createRequire(import.meta.url).resolve(pkgSpecifier);
}

export const RUNTIME_WASM = (): string => wasmPath("tree-sitter.wasm", "web-tree-sitter/tree-sitter.wasm");
export const PYTHON_WASM = (): string =>
  wasmPath("tree-sitter-python.wasm", "tree-sitter-python/tree-sitter-python.wasm");

let parser: Parser | undefined;
let loading: Promise<void> | undefined;

/** One-time async init per process. Idempotent; call before the (sync) Python indexer. */
export function initPython(): Promise<void> {
  loading ??= (async () => {
    await Parser.init({ locateFile: () => RUNTIME_WASM() });
    const p = new Parser();
    p.setLanguage(await Language.load(PYTHON_WASM()));
    parser = p;
  })();
  return loading;
}

export function pythonParser(): Parser {
  if (!parser) throw new Error("python grammar not initialised: await initPython() first");
  return parser;
}
