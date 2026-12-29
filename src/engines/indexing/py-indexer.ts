import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import type { Node } from "web-tree-sitter";
import type { SourceFile } from "../../contracts/repository.ts";
import { type GraphBuilder, OrdinalCounter, isTestEntry, isTestPath, stableId } from "./index-common.ts";
import { type Binding, type FileFacts, type PyScope, callFact, paramNames, resolveFacts } from "./py-indexer/calls.ts";
import { pyFingerprint } from "./py-indexer/fingerprint.ts";
import { pythonParser } from "./py-indexer/grammar.ts";
import { chainOf, collectBinding, collectParams, noteMethod } from "./py-indexer/types.ts";

// Builtin Python indexer (tree-sitter, WASM). Syntax only: no type checking, no execution of repo
// code. Entities (Function/Method/Class), `exported`, cyclomatic complexity and Import edges with
// path resolution. Shares GraphBuilder with the TypeScript indexer, so ids, ordinals and the
// shape of `data` are the same. Sources are read through `read` (the IndexInput fs overlay).

export { initPython } from "./py-indexer/grammar.ts";

export function isPythonPath(rel: string): boolean {
  return rel.endsWith(".py");
}

const BRANCHES = new Set([
  "if_statement",
  "elif_clause",
  "conditional_expression",
  "for_statement",
  "while_statement",
  "except_clause",
  "except_group_clause",
  "case_clause",
  "boolean_operator",
  "if_clause",
]);

/** McCabe complexity of a function body; nested defs and classes are entities of their own. */
export function pyCyclomatic(body: Node): number {
  let n = 1;
  const visit = (node: Node): void => {
    if (BRANCHES.has(node.type)) n++;
    for (const c of node.namedChildren) {
      if (c && c.type !== "function_definition" && c.type !== "class_definition") visit(c);
    }
  };
  visit(body);
  return n;
}

/** First ERROR/MISSING node in document order, as a 1-based line. */
function firstErrorLine(node: Node): number {
  if (node.isError || node.isMissing) return node.startPosition.row + 1;
  for (const c of node.children) if (c?.hasError) return firstErrorLine(c);
  return node.startPosition.row + 1;
}

/** Last line of a node; a node ending at column 0 stops on the previous line. */
function endRow(node: Node): number {
  const { row, column } = node.endPosition;
  return column === 0 && row > node.startPosition.row ? row - 1 : row;
}

function decode(src: string): string {
  return src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
}

export type PyReader = (abs: string) => string | undefined;

type PyFile = { file: SourceFile; id: string; tree: ReturnType<ReturnType<typeof pythonParser>["parse"]> };

/** Entities, scopes and raw call/heritage facts of one file; `scopes` maps import nodes to their scope. */
function discover(
  builder: GraphBuilder,
  f: SourceFile,
  fileId: string,
  root: Node,
): { facts: FileFacts; scopes: Map<number, PyScope> } {
  const ordinals = new OrdinalCounter();
  const module: PyScope = { kind: "module", id: fileId, qname: "", table: new Map(), vars: new Map() };
  const facts: FileFacts = { rel: f.rel, broken: root.hasError, module, classes: [], calls: [] };
  const scopes = new Map<number, PyScope>();
  // `outer` is the decorated definition when `node` has decorators.
  const declare = (node: Node, scope: PyScope, outer: Node = node): void => {
    const name = node.childForFieldName("name")?.text;
    const body = node.childForFieldName("body");
    if (!name || !body) return;
    const isClass = node.type === "class_definition";
    const kind = isClass ? "Class" : scope.kind === "class" ? "Method" : "Function";
    const qname = scope.qname ? `${scope.qname}.${name}` : name;
    const id = builder.addEntity({
      fileRel: f.rel,
      fileId,
      parentId: scope.id,
      kind,
      name,
      qname,
      ordinal: ordinals.next(kind, qname),
      start: outer.startPosition.row,
      end: endRow(node),
      cc: isClass ? undefined : pyCyclomatic(body),
      ...pyFingerprint(outer),
    });
    if (scope.kind === "module" && !name.startsWith("_")) builder.markExported(id, fileId);
    scope.table.set(name, { t: "ent", id, kind });
    const inner: PyScope = {
      kind: isClass ? "class" : "function",
      id,
      qname,
      parent: scope,
      table: new Map(),
      vars: new Map(),
    };
    if (scope.cls) {
      scope.cls.members.set(name, { id, kind });
      if (kind === "Method") scope.cls.methods.push({ name, id });
    }
    if (isClass) {
      const bases = (node.childForFieldName("superclasses")?.namedChildren ?? []).flatMap((a) => {
        const chain = a ? chainOf(a) : undefined;
        return chain ? [chain] : [];
      });
      inner.cls = {
        id,
        defScope: scope,
        bases,
        members: new Map(),
        methods: [],
        scope: inner,
        attrs: new Map(),
        properties: new Set(),
        entersSelf: new Set(),
        test: isTestPath(f.rel),
        broken: facts.broken,
      };
      facts.classes.push(inner.cls);
    } else {
      const params = node.childForFieldName("parameters");
      for (const p of paramNames(params)) inner.table.set(p, { t: "unres" });
      collectParams(params, inner, scope);
      if (scope.cls) noteMethod(scope.cls, id, inner, node, outer);
    }
    visit(body, inner);
  };
  const visit = (node: Node, scope: PyScope): void => {
    for (const c of node.namedChildren) {
      if (!c || c.type === "ERROR") continue;
      if (c.type === "function_definition" || c.type === "class_definition") declare(c, scope);
      else if (c.type === "decorated_definition") {
        for (const d of c.namedChildren) if (d?.type === "decorator") visit(d, scope);
        const def = c.childForFieldName("definition");
        if (def) declare(def, scope, c);
      } else {
        if (c.type === "call") facts.calls.push(callFact(c, scope));
        else if (c.type === "import_statement" || c.type === "import_from_statement") scopes.set(c.id, scope);
        else collectBinding(c, scope);
        visit(c, scope);
      }
    }
  };
  visit(root, module);
  return { facts, scopes };
}

const dotted = (n: Node): string[] => n.text.split(".").map((s) => s.trim());

/** Import resolution over the indexed `.py` files; roots are the repo, then `src/`. */
class Resolver {
  private readonly rels: ReadonlySet<string>;

  constructor(rels: ReadonlySet<string>) {
    this.rels = rels;
  }

  private module(dir: string, parts: string[]): string | undefined {
    const base = posix.join(dir, ...parts);
    if (parts.length > 0 && this.rels.has(`${base}.py`)) return `${base}.py`;
    return this.rels.has(posix.join(base, "__init__.py")) ? posix.join(base, "__init__.py") : undefined;
  }

  absolute(parts: string[]): string | undefined {
    return this.module("", parts) ?? this.module("src", parts);
  }

  /** `level` leading dots from file `rel`; undefined when that climbs above the repo root. */
  relative(rel: string, level: number, parts: string[]): { dir: string; file?: string } | undefined {
    const dirParts = posix.dirname(rel) === "." ? [] : posix.dirname(rel).split("/");
    if (level - 1 > dirParts.length) return undefined;
    const dir = dirParts.slice(0, dirParts.length - (level - 1)).join("/");
    return { dir, file: this.module(dir, parts) };
  }

  submodule(dir: string, parts: string[], name: string): string | undefined {
    return this.module(dir, [...parts, name]);
  }
}

type ImportNames = { names: string[][]; aliases: (string | undefined)[]; wildcard: boolean };

function importedNames(stmt: Node): ImportNames {
  const entries = stmt.childrenForFieldName("name").flatMap((n) => {
    if (!n) return [];
    const aliased = n.type === "aliased_import";
    const target = aliased ? n.childForFieldName("name") : n;
    return target ? [{ parts: dotted(target), alias: aliased ? n.childForFieldName("alias")?.text : undefined }] : [];
  });
  return {
    names: entries.map((e) => e.parts),
    aliases: entries.map((e) => e.alias),
    wildcard: stmt.namedChildren.some((c) => c?.type === "wildcard_import"),
  };
}

function collectImports(
  builder: GraphBuilder,
  resolver: Resolver,
  f: SourceFile,
  fileId: string,
  root: Node,
  facts: FileFacts,
  scopes: Map<number, PyScope>,
): void {
  const external = new Set<string>();
  const link = (target: string | undefined): void => {
    if (target) builder.addLink("Import", fileId, stableId(builder.repoId, "File", target));
  };
  const plain = (stmt: Node, bind: (name: string, b: Binding) => void): void => {
    const { names, aliases } = importedNames(stmt);
    names.forEach((parts, i) => {
      const hit = resolver.absolute(parts);
      link(hit);
      if (hit) bind(aliases[i] ?? parts.join("."), { t: "mod", file: hit });
      else {
        external.add(parts[0]);
        bind(aliases[i] ?? parts[0], { t: "ext" });
      }
    });
  };
  const from = (stmt: Node, bind: (name: string, b: Binding) => void): void => {
    const mod = stmt.childForFieldName("module_name");
    if (!mod) return;
    const { names, aliases, wildcard } = importedNames(stmt);
    const isRelative = mod.type === "relative_import";
    const dottedMod = isRelative ? mod.namedChildren.find((c) => c?.type === "dotted_name") : mod;
    const parts = dottedMod ? dotted(dottedMod) : [];
    let dir = "";
    let modFile: string | undefined;
    if (isRelative) {
      const level = (mod.namedChildren.find((c) => c?.type === "import_prefix")?.text ?? ".").length;
      const r = resolver.relative(f.rel, level, parts);
      if (!r) {
        builder.stats.unresolvedImports++;
        return;
      }
      ({ dir, file: modFile } = r);
    } else modFile = resolver.absolute(parts);
    const subs = names.map((n) =>
      isRelative ? resolver.submodule(dir, parts, n[0]) : (resolver.absolute([...parts, n[0]]) ?? undefined),
    );
    const targets = subs.map((sub) => sub ?? modFile);
    if (wildcard || names.length === 0) targets.push(modFile);
    if (targets.some((t) => t === undefined)) {
      if (isRelative) builder.stats.unresolvedImports++;
      else external.add(parts[0]);
    }
    for (const t of targets) link(t);
    names.forEach((n, i) => {
      const sub = subs[i];
      const local = aliases[i] ?? n[0];
      if (sub) bind(local, { t: "mod", file: sub });
      else if (modFile) bind(local, { t: "from", file: modFile, name: n[0] });
      else bind(local, isRelative ? { t: "unres" } : { t: "ext" });
    });
  };
  const visit = (node: Node): void => {
    for (const c of node.namedChildren) {
      if (!c || c.type === "ERROR") continue;
      const scope = scopes.get(c.id) ?? facts.module;
      const bind = (name: string, b: Binding) => scope.table.set(name, b);
      if (c.type === "import_statement") plain(c, bind);
      else if (c.type === "import_from_statement") from(c, bind);
      else visit(c);
    }
  };
  visit(root);
  builder.setExternal(fileId, external);
}

/** Indexes `.py` files into `builder`. The grammar must be initialised (initPython). */
export function indexPython(builder: GraphBuilder, files: SourceFile[], read: PyReader | undefined): void {
  const parser = pythonParser();
  const rels = new Set(files.map((f) => f.rel));
  const resolver = new Resolver(rels);
  const parsed: PyFile[] = [];
  // Per-language fallback: no test_*.py / *_test.py among the Python files means every Python test file is an entry.
  const hasEntries = files.some((f) => isTestEntry(f.rel));
  for (const f of files) {
    const raw = read ? read(f.abs) : readFileSync(f.abs, "utf-8");
    if (raw === undefined) continue;
    const text = decode(raw);
    const tree = parser.parse(text);
    if (!tree) continue;
    const isTest = isTestPath(f.rel);
    const id = builder.addFile({
      rel: f.rel,
      sha: createHash("sha256").update(text).digest("hex").slice(0, 16),
      loc: text.split("\n").length,
      isTest,
      testEntry: hasEntries ? isTestEntry(f.rel) : isTest,
    });
    if (tree.rootNode.hasError) {
      builder.stats.syntaxErrors.push({
        file: f.rel,
        message: `syntax error at line ${firstErrorLine(tree.rootNode)}`,
      });
    }
    parsed.push({ file: f, id, tree });
  }
  const all: FileFacts[] = [];
  for (const p of parsed) {
    const root = p.tree?.rootNode as Node;
    const { facts, scopes } = discover(builder, p.file, p.id, root);
    collectImports(builder, resolver, p.file, p.id, root, facts, scopes);
    all.push(facts);
    p.tree?.delete();
  }
  resolveFacts(builder, all);
}
