import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { extname, join, posix } from "node:path";
import ts from "typescript";
import type { Graph, GraphLink, GraphNode } from "./graph.ts";
import { type Skipped, type SourceFile, walkSources } from "./walk.ts";

// Builtin indexer: TypeScript compiler API over JS/TS sources. Runs in-process, reads
// files only (never executes repo code, no network), resolves calls/references through
// the type checker (so homonyms in different files, aliases, barrels, `this.m()` and
// `super` resolve to the right declaration) and emits the same {path, nodes, links}
// shape the MCP tools already read, without any source code.

export const GENERATOR = "codegraph-builtin/2";

export type EntityKind = "Function" | "Method" | "Class" | "Interface" | "Type" | "Enum" | "Namespace";
export type LinkKind = "Call" | "Reference" | "Inheritance" | "Implementation" | "Override" | "Import";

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

const TEST_FILE = /(^|\/)(__tests__|__test__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef", "observer", "useCallback"]);

export function stableId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24);
}

export function isTestPath(rel: string): boolean {
  return TEST_FILE.test(rel);
}

const TEST_ENTRY_JS = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/i;

/**
 * Per-language rule: is `rel` a runnable test file (as opposed to a helper or fixture under test/)?
 * Other languages add their own rule here.
 */
export function isTestEntry(rel: string): boolean {
  return TEST_ENTRY_JS.test(rel);
}

/** Bare specifier → package name ("@scope/pkg/x" → "@scope/pkg", "node:fs" → "node:fs"). */
export function packageName(spec: string): string {
  if (spec.startsWith("node:")) return spec;
  const parts = spec.split("/");
  return spec.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function isRelativeSpecifier(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === ".." || spec.startsWith("/");
}

/** File-system view the indexer reads through; defaults to the real one (ts.sys). */
export type IndexFs = {
  fileExists(p: string): boolean;
  readFile(p: string): string | undefined;
  directoryExists(p: string): boolean;
  getDirectories(p: string): string[];
  realpath(p: string): string;
};

export type IndexInput = { files: SourceFile[]; skipped: Skipped[]; fs?: IndexFs };

function compilerOptions(root: string, fs?: IndexFs): ts.CompilerOptions {
  let fromConfig: ts.CompilerOptions = {};
  const configPath = join(root, "tsconfig.json");
  const exists = fs ? fs.fileExists(configPath) : existsSync(configPath);
  if (exists) {
    const read = ts.readConfigFile(configPath, fs ? fs.readFile : ts.sys.readFile);
    if (!read.error) {
      const parseHost: ts.ParseConfigHost = fs
        ? {
            useCaseSensitiveFileNames: true,
            readDirectory: () => [],
            fileExists: fs.fileExists,
            readFile: fs.readFile,
          }
        : ts.sys;
      fromConfig = ts.parseJsonConfigFileContent(read.config, parseHost, root, undefined, configPath).options;
    }
  }
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    jsx: ts.JsxEmit.Preserve,
    ...fromConfig,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    // No default lib: keeps the program small and avoids needing lib.*.d.ts next to the
    // bundle. Calls into builtins (Array#map, Promise) simply count as external/unresolved.
    noLib: true,
    types: [],
    skipLibCheck: true,
    maxNodeModuleJsDepth: 0,
    allowImportingTsExtensions: true,
    composite: false,
    declaration: false,
    plugins: [],
  };
  if (fromConfig.moduleResolution === undefined) {
    options.module = ts.ModuleKind.ESNext;
    options.moduleResolution = ts.ModuleResolutionKind.Bundler;
  }
  return options;
}

function propertyNameText(name: ts.PropertyName | ts.BindingName): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    return name.text;
  if (ts.isComputedPropertyName(name)) {
    const e = name.expression;
    return ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) ? e.text : `[${e.getText()}]`;
  }
  return name.getText();
}

function unwrapExpression(e: ts.Expression): ts.Expression {
  let cur = e;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/** Function-like value of an initializer, seeing through `memo(...)`-style component wrappers. */
function functionValue(e: ts.Expression | undefined): ts.FunctionLikeDeclaration | undefined {
  if (!e) return undefined;
  const v = unwrapExpression(e);
  if (ts.isArrowFunction(v) || ts.isFunctionExpression(v)) return v;
  if (ts.isCallExpression(v) && v.arguments.length > 0) {
    const callee = ts.isPropertyAccessExpression(v.expression) ? v.expression.name.text : v.expression.getText();
    if (COMPONENT_WRAPPERS.has(callee)) return functionValue(v.arguments[0]);
  }
  return undefined;
}

/** `exports.x = …` / `module.exports.x = …` → "x". */
function commonJsExportName(left: ts.Expression): string | undefined {
  if (!ts.isPropertyAccessExpression(left)) return undefined;
  const obj = left.expression;
  const isExports = ts.isIdentifier(obj) && obj.text === "exports";
  const isModuleExports =
    ts.isPropertyAccessExpression(obj) &&
    ts.isIdentifier(obj.expression) &&
    obj.expression.text === "module" &&
    obj.name.text === "exports";
  return isExports || isModuleExports ? left.name.text : undefined;
}

function isModuleExports(e: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(e) &&
    ts.isIdentifier(e.expression) &&
    e.expression.text === "module" &&
    e.name.text === "exports"
  );
}

/**
 * Identifiers exported by top-level `module.exports = name` or `module.exports = { a, b: c }`
 * (also `exports = module.exports = …`). Shorthand properties yield their name node.
 */
function moduleExportsValues(sf: ts.SourceFile): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st)) continue;
    let e: ts.Expression = st.expression;
    let found = false;
    while (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      found ||= isModuleExports(e.left);
      e = e.right;
    }
    if (!found) continue;
    e = unwrapExpression(e);
    if (ts.isIdentifier(e)) out.push(e);
    if (!ts.isObjectLiteralExpression(e)) continue;
    for (const p of e.properties) {
      if (ts.isShorthandPropertyAssignment(p)) out.push(p.name);
      else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer)) out.push(p.initializer);
    }
  }
  return out;
}

/** True when `node` is (the value of) a declaration indexed as its own entity. */
function startsEntity(node: ts.Node): boolean {
  if (entityOf(node)) return true;
  const p = node.parent;
  return Boolean(
    p && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && entityOf(p)?.declNodes.includes(node),
  );
}

/**
 * McCabe complexity of one function body. Nested functions indexed as their own entities are
 * not counted; anonymous callbacks (no entity of their own) count toward the enclosing function.
 */
export function cyclomatic(body: ts.Node | undefined): number {
  if (!body) return 1;
  let n = 1;
  const visit = (node: ts.Node): void => {
    if (node !== body && ts.isFunctionLike(node) && startsEntity(node)) return;
    switch (node.kind) {
      case ts.SyntaxKind.IfStatement:
      case ts.SyntaxKind.ConditionalExpression:
      case ts.SyntaxKind.CaseClause:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement:
      case ts.SyntaxKind.CatchClause:
        n++;
        break;
      case ts.SyntaxKind.BinaryExpression: {
        const op = (node as ts.BinaryExpression).operatorToken.kind;
        if (
          op === ts.SyntaxKind.AmpersandAmpersandToken ||
          op === ts.SyntaxKind.BarBarToken ||
          op === ts.SyntaxKind.QuestionQuestionToken ||
          op === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
          op === ts.SyntaxKind.BarBarEqualsToken ||
          op === ts.SyntaxKind.QuestionQuestionEqualsToken
        ) {
          n++;
        }
        break;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return n;
}

type EntityDecl = {
  kind: EntityKind;
  name: string;
  /** Node whose range the entity covers. */
  rangeNode: ts.Node;
  /** Declarations the checker may report for this entity's symbol. */
  declNodes: ts.Node[];
  /** Body for complexity (functions/methods only). */
  body?: ts.Node;
};

/** Returns the entity declared by `node`, if it declares one we track. */
function entityOf(node: ts.Node): EntityDecl | undefined {
  if (ts.isFunctionDeclaration(node)) {
    if (!node.body) return undefined; // overload signature: mapped to the implementation later
    return {
      kind: "Function",
      name: node.name?.text ?? "default",
      rangeNode: node,
      declNodes: [node],
      body: node.body,
    };
  }
  if (ts.isClassDeclaration(node)) {
    return { kind: "Class", name: node.name?.text ?? "default", rangeNode: node, declNodes: [node] };
  }
  if (ts.isMethodDeclaration(node)) {
    const isAbstract = ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Abstract;
    if (!node.body && !isAbstract) return undefined;
    return { kind: "Method", name: propertyNameText(node.name), rangeNode: node, declNodes: [node], body: node.body };
  }
  if (ts.isConstructorDeclaration(node)) {
    if (!node.body) return undefined;
    return { kind: "Method", name: "constructor", rangeNode: node, declNodes: [node], body: node.body };
  }
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    const prefix = ts.isGetAccessorDeclaration(node) ? "get" : "set";
    return {
      kind: "Method",
      name: `${prefix} ${propertyNameText(node.name)}`,
      rangeNode: node,
      declNodes: [node],
      body: node.body,
    };
  }
  if (ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) {
    const fn = functionValue(node.initializer);
    if (!fn) return undefined;
    return { kind: "Method", name: propertyNameText(node.name), rangeNode: node, declNodes: [node, fn], body: fn.body };
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const list = node.parent;
    const statement = ts.isVariableDeclarationList(list) && list.declarations.length === 1 ? list.parent : node;
    const init = unwrapExpression(node.initializer);
    if (ts.isClassExpression(init)) {
      return { kind: "Class", name: node.name.text, rangeNode: statement, declNodes: [node, init] };
    }
    const fn = functionValue(node.initializer);
    if (!fn) return undefined;
    return { kind: "Function", name: node.name.text, rangeNode: statement, declNodes: [node, fn], body: fn.body };
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isExpressionStatement(node.parent)
  ) {
    const name = commonJsExportName(node.left);
    if (!name) return undefined;
    const right = unwrapExpression(node.right);
    if (ts.isClassExpression(right)) {
      return { kind: "Class", name, rangeNode: node.parent, declNodes: [node, node.left, right] };
    }
    const fn = functionValue(node.right);
    if (!fn) return undefined;
    return { kind: "Function", name, rangeNode: node.parent, declNodes: [node, node.left, fn], body: fn.body };
  }
  if (ts.isInterfaceDeclaration(node))
    return { kind: "Interface", name: node.name.text, rangeNode: node, declNodes: [node] };
  if (ts.isTypeAliasDeclaration(node))
    return { kind: "Type", name: node.name.text, rangeNode: node, declNodes: [node] };
  if (ts.isEnumDeclaration(node)) return { kind: "Enum", name: node.name.text, rangeNode: node, declNodes: [node] };
  if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
    return { kind: "Namespace", name: node.name.text, rangeNode: node, declNodes: [node] };
  }
  return undefined;
}

/** True when `id` is the declared name of its parent (not a use). */
function isDeclarationName(id: ts.Node): boolean {
  const p = id.parent;
  return (
    ((ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isBindingElement(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isEnumMember(p) ||
      ts.isModuleDeclaration(p) ||
      ts.isTypeParameterDeclaration(p) ||
      ts.isJsxAttribute(p) ||
      ts.isLabeledStatement(p)) &&
      (p as ts.NamedDeclaration).name === id) ||
    ts.isImportSpecifier(p) ||
    ts.isImportClause(p) ||
    ts.isNamespaceImport(p) ||
    ts.isImportEqualsDeclaration(p) ||
    ts.isExportSpecifier(p) ||
    ts.isBreakOrContinueStatement(p)
  );
}

export function buildIndex(root: string, repoId: string): BuiltinGraph {
  return buildIndexFrom(root, repoId, walkSources(root));
}

export function buildIndexFrom(root: string, repoId: string, input: IndexInput): BuiltinGraph {
  const t0 = Date.now();
  const { files, skipped, fs } = input;
  const byAbs = new Map<string, SourceFile>(files.map((f) => [f.abs, f]));

  const options = compilerOptions(root, fs);
  const host = ts.createCompilerHost(options, true);
  if (fs) {
    host.fileExists = fs.fileExists;
    host.readFile = fs.readFile;
    host.directoryExists = fs.directoryExists;
    host.getDirectories = fs.getDirectories;
    host.realpath = fs.realpath;
  }
  const realpath = (p: string): string => {
    try {
      return host.realpath ? host.realpath(p) : p;
    } catch {
      return p;
    }
  };
  const resolutionCache = ts.createModuleResolutionCache(root, (s) => s, options);
  // Resolution result per (containing file, specifier): indexed file, external package or unresolved.
  type Resolution = { file?: SourceFile; external?: string };
  const resolutions = new Map<string, Resolution>();
  const resolve = (spec: string, containingFile: string, mode?: ts.ResolutionMode): Resolution => {
    const key = `${containingFile}\u0000${spec}`;
    const cached = resolutions.get(key);
    if (cached) return cached;
    const r = ts.resolveModuleName(spec, containingFile, options, host, resolutionCache, undefined, mode);
    const resolved = r.resolvedModule;
    let out: Resolution = {};
    const file = resolved ? byAbs.get(realpath(resolved.resolvedFileName)) : undefined;
    if (file) out = { file };
    else if (!isRelativeSpecifier(spec) && (!resolved || resolved.isExternalLibraryImport || !file)) {
      out = { external: packageName(spec) };
    }
    resolutions.set(key, out);
    return out;
  };
  // Only indexed files ever enter the program: no node_modules, nothing outside the repo.
  host.resolveModuleNameLiterals = (literals, containingFile, _redirected, _opts, containingSourceFile) =>
    literals.map((lit) => {
      const mode = ts.getModeForUsageLocation(containingSourceFile, lit, options);
      const r = resolve(lit.text, containingFile, mode);
      return {
        resolvedModule: r.file
          ? {
              resolvedFileName: r.file.abs,
              extension: extname(r.file.abs) as ts.Extension,
              isExternalLibraryImport: false,
            }
          : undefined,
      };
    });

  const program = ts.createProgram({ rootNames: files.map((f) => f.abs), options, host });
  const checker = program.getTypeChecker();

  const nodes: GraphNode[] = [];
  const nodeById = new Map<string, GraphNode>();
  const declToId = new Map<ts.Node, string>();
  const ownerOf = new Map<ts.Node, string>();
  const entityIds = new Set<string>();
  const stats: IndexStats = {
    files: 0,
    entities: 0,
    links: { Call: 0, Reference: 0, Inheritance: 0, Implementation: 0, Override: 0, Import: 0 },
    unresolvedCalls: 0,
    externalCalls: 0,
    unresolvedImports: 0,
    syntaxErrors: [],
    skipped,
    ms: 0,
  };

  const addNode = (n: GraphNode): GraphNode => {
    nodes.push(n);
    nodeById.set(n.id, n);
    return n;
  };
  const addChild = (parentId: string, childId: string) => {
    (nodeById.get(parentId)?.data?.children as string[] | undefined)?.push(childId);
  };

  // --- Folders and files ---
  const folderId = (rel: string) => stableId(repoId, "Folder", rel);
  addNode({ id: folderId(""), name: "", type: "Folder", path: root, data: { children: [] } });
  const ensureFolder = (rel: string): string => {
    const id = folderId(rel);
    if (nodeById.has(id)) return id;
    const parentRel = posix.dirname(rel) === "." ? "" : posix.dirname(rel);
    const parentId = ensureFolder(parentRel);
    addNode({ id, name: rel, type: "Folder", parent_id: parentId, path: join(root, rel), data: { children: [] } });
    addChild(parentId, id);
    return id;
  };

  type FileCtx = { file: SourceFile; sf: ts.SourceFile; id: string; external: Set<string> };
  const fileCtxs: FileCtx[] = [];
  // Fallback: a repo without any conventional entry file (mocha, node --test on test/foo.js) runs all its test files.
  const hasEntries = files.some((f) => isTestEntry(f.rel));
  for (const file of files) {
    const sf = program.getSourceFile(file.abs);
    if (!sf) continue;
    const dir = posix.dirname(file.rel) === "." ? "" : posix.dirname(file.rel);
    const parentId = ensureFolder(dir);
    const id = stableId(repoId, "File", file.rel);
    addNode({
      id,
      name: file.rel,
      type: "File",
      parent_id: parentId,
      path: join(root, file.rel),
      data: {
        children: [],
        sha: createHash("sha256").update(sf.text).digest("hex").slice(0, 16),
        loc: sf.getLineAndCharacterOfPosition(sf.end).line + 1,
        isTest: isTestPath(file.rel),
        testEntry: hasEntries ? isTestEntry(file.rel) : isTestPath(file.rel),
      },
    });
    addChild(parentId, id);
    fileCtxs.push({ file, sf, id, external: new Set() });
    stats.files++;
    const diags = program.getSyntacticDiagnostics(sf);
    if (diags.length > 0) {
      stats.syntaxErrors.push({ file: file.rel, message: ts.flattenDiagnosticMessageText(diags[0].messageText, " ") });
    }
  }

  // --- Pass 1: entities ---
  for (const ctx of fileCtxs) {
    const { sf, file } = ctx;
    const ordinals = new Map<string, number>();
    const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line;
    const visit = (node: ts.Node, parentId: string, prefix: string): void => {
      const decl = entityOf(node);
      if (!decl) {
        // `const handlers = { create() {} }`: members are qualified by the variable name.
        const objectName =
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isObjectLiteralExpression(unwrapExpression(node.initializer))
            ? node.name.text
            : undefined;
        const childPrefix = objectName ? (prefix ? `${prefix}.${objectName}` : objectName) : prefix;
        ts.forEachChild(node, (c) => visit(c, parentId, childPrefix));
        return;
      }
      const qname = prefix ? `${prefix}.${decl.name}` : decl.name;
      const key = `${decl.kind}\u0000${qname}`;
      const ordinal = ordinals.get(key) ?? 0;
      ordinals.set(key, ordinal + 1);
      const id = stableId(repoId, file.rel, decl.kind, qname, String(ordinal));
      const start = line(decl.rangeNode.getStart(sf));
      const end = line(decl.rangeNode.end);
      const data: Record<string, unknown> = { children: [], start, end, qname, loc: end - start + 1 };
      if (decl.body !== undefined || decl.kind === "Function" || decl.kind === "Method") {
        data.cc = cyclomatic(decl.body);
      }
      addNode({ id, name: decl.name, type: decl.kind, file_id: ctx.id, parent_id: parentId, data });
      addChild(parentId, id);
      entityIds.add(id);
      stats.entities++;
      for (const d of decl.declNodes) declToId.set(d, id);
      ownerOf.set(node, id);
      ts.forEachChild(node, (c) => visit(c, id, qname));
    };
    visit(sf, ctx.id, "");
  }

  /** True when `sym` is an import binding of a module that is not an indexed file. */
  const isExternalImport = (sym: ts.Symbol): boolean =>
    (sym.declarations ?? []).some((d) => {
      let cur: ts.Node | undefined = d;
      while (
        cur &&
        !ts.isImportDeclaration(cur) &&
        !ts.isImportEqualsDeclaration(cur) &&
        !ts.isVariableDeclaration(cur)
      ) {
        cur = cur.parent;
      }
      if (!cur) return false;
      let spec: ts.Expression | undefined;
      if (ts.isImportDeclaration(cur)) spec = cur.moduleSpecifier;
      else if (ts.isImportEqualsDeclaration(cur) && ts.isExternalModuleReference(cur.moduleReference)) {
        spec = cur.moduleReference.expression;
      } else if (ts.isVariableDeclaration(cur) && cur.initializer && ts.isCallExpression(cur.initializer)) {
        const c = cur.initializer;
        if (ts.isIdentifier(c.expression) && c.expression.text === "require") spec = c.arguments[0];
      }
      if (!spec || !ts.isStringLiteralLike(spec)) return false;
      return !resolve(spec.text, d.getSourceFile().fileName).file;
    });

  const symbolTarget = (sym: ts.Symbol | undefined): { id?: string; external: boolean } => {
    if (!sym) return { external: false };
    if (isExternalImport(sym)) return { external: true };
    let s = sym;
    if (s.flags & ts.SymbolFlags.Alias) {
      try {
        s = checker.getAliasedSymbol(s);
      } catch {
        return { external: false };
      }
    }
    const decls = s.declarations ?? [];
    for (const d of decls) {
      const id = declToId.get(d);
      if (id) return { id, external: false };
    }
    // Overloads / ambient signatures: map to the implementation in the same symbol.
    for (const d of decls) {
      if (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isConstructorDeclaration(d)) {
        const impl = decls.find((x) => declToId.has(x));
        if (impl) return { id: declToId.get(impl), external: false };
      }
    }
    const external = decls.length > 0 && decls.every((d) => !byAbs.has(d.getSourceFile().fileName));
    return { external };
  };

  // --- Exported flags ---
  for (const ctx of fileCtxs) {
    const markExported = (sym: ts.Symbol | undefined) => {
      const { id } = symbolTarget(sym);
      const n = id ? nodeById.get(id) : undefined;
      if (n?.data && n.file_id === ctx.id) n.data.exported = true;
    };
    const fileSym = checker.getSymbolAtLocation(ctx.sf);
    for (const exp of fileSym ? checker.getExportsOfModule(fileSym) : []) markExported(exp);
    // CommonJS `module.exports = { a, b: c }` / `module.exports = name`: the checker exposes these
    // as a single `export=` symbol, so mark the referenced local entities explicitly.
    for (const value of moduleExportsValues(ctx.sf)) {
      markExported(
        ts.isShorthandPropertyAssignment(value.parent)
          ? checker.getShorthandAssignmentValueSymbol(value.parent)
          : checker.getSymbolAtLocation(value),
      );
    }
  }

  // --- Pass 2: calls, references, heritage, imports ---
  const linkMap = new Map<string, GraphLink & { data: Record<string, unknown> }>();
  const addLink = (type: LinkKind, source: string, target: string, data: Record<string, unknown> = {}) => {
    if (source === target && type !== "Call") return;
    const key = `${type}\u0000${source}\u0000${target}`;
    const existing = linkMap.get(key);
    if (existing) {
      existing.data.count = (existing.data.count as number) + 1;
      return;
    }
    linkMap.set(key, { source_id: source, target_id: target, type, data: { count: 1, ...data } });
  };

  for (const ctx of fileCtxs) {
    const { sf } = ctx;
    const handled = new Set<ts.Node>();
    const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;

    const calleeNode = (expr: ts.Expression): ts.Node | undefined => {
      const e = unwrapExpression(expr);
      if (ts.isIdentifier(e)) return e;
      if (ts.isPropertyAccessExpression(e)) return e.name;
      if (e.kind === ts.SyntaxKind.SuperKeyword) return e;
      return undefined;
    };

    /** `ns.fn()` / `pkg.a.b()` where the leftmost name is an external import. */
    const receiverIsExternal = (expr: ts.Expression): boolean => {
      let e = unwrapExpression(expr);
      while (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e) || ts.isElementAccessExpression(e)) {
        e = unwrapExpression(e.expression);
      }
      if (!ts.isIdentifier(e)) return false;
      const sym = checker.getSymbolAtLocation(e);
      return sym ? symbolTarget(sym).external : false;
    };

    const recordImport = (spec: string, at: ts.Node, extra: Record<string, unknown> = {}) => {
      const mode = ts.isStringLiteralLike(at) ? ts.getModeForUsageLocation(sf, at, options) : undefined;
      const r = resolve(spec, ctx.file.abs, mode);
      if (r.file) {
        const targetId = stableId(repoId, "File", r.file.rel);
        if (targetId !== ctx.id) addLink("Import", ctx.id, targetId, extra);
      } else if (r.external) {
        ctx.external.add(r.external);
      } else {
        stats.unresolvedImports++;
      }
    };

    const visit = (node: ts.Node, owner: string): void => {
      const own = ownerOf.get(node) ?? owner;

      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier;
        if (spec && ts.isStringLiteral(spec)) {
          const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : node.isTypeOnly;
          recordImport(spec.text, spec, typeOnly ? { typeOnly: true } : {});
        }
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        const e = node.moduleReference.expression;
        if (ts.isStringLiteral(e)) recordImport(e.text, e);
      }

      if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node)) {
        const selfId = ownerOf.get(node) ?? declToId.get(node);
        for (const clause of node.heritageClauses ?? []) {
          const type =
            clause.token === ts.SyntaxKind.ImplementsKeyword && !ts.isInterfaceDeclaration(node)
              ? "Implementation"
              : "Inheritance";
          for (const t of clause.types) {
            const target = calleeNode(t.expression);
            if (!target) continue;
            handled.add(target);
            const { id } = symbolTarget(checker.getSymbolAtLocation(target));
            if (id && selfId) addLink(type, selfId, id);
            // Methods overriding a base-class member: callers of the base method may dispatch here.
            if (clause.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node)) {
              const baseType = checker.getTypeAtLocation(t);
              for (const member of node.members) {
                const memberId = declToId.get(member);
                if (!memberId || !member.name || ts.isConstructorDeclaration(member)) continue;
                const prop = baseType.getProperty(propertyNameText(member.name));
                const baseId = prop?.declarations?.map((d) => declToId.get(d)).find(Boolean);
                if (baseId && baseId !== memberId) addLink("Override", memberId, baseId);
              }
            }
          }
        }
      }

      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = unwrapExpression(node.expression);
        const args = node.arguments ?? ts.factory.createNodeArray();
        const firstArg = args[0];
        if (
          ts.isCallExpression(node) &&
          ((ts.isIdentifier(callee) && callee.text === "require") || callee.kind === ts.SyntaxKind.ImportKeyword) &&
          firstArg &&
          ts.isStringLiteralLike(firstArg)
        ) {
          recordImport(firstArg.text, firstArg, { dynamic: callee.kind === ts.SyntaxKind.ImportKeyword });
        } else {
          const target = calleeNode(node.expression);
          if (target) {
            handled.add(target);
            const { id, external } = symbolTarget(checker.getSymbolAtLocation(target));
            if (id) addLink("Call", own, id, { line: line(node), ...(ts.isNewExpression(node) ? { new: true } : {}) });
            else if (external || receiverIsExternal(node.expression)) stats.externalCalls++;
            else stats.unresolvedCalls++;
          }
        }
      } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const target = calleeNode(node.tagName as ts.Expression);
        if (target) {
          handled.add(target);
          const { id } = symbolTarget(checker.getSymbolAtLocation(target));
          if (id) addLink("Call", own, id, { line: line(node), jsx: true });
        }
      } else if (ts.isIdentifier(node) && !handled.has(node) && !isDeclarationName(node)) {
        // Values passed around (callbacks, handler maps, `this.handle`) and type uses.
        const p = node.parent;
        const { id } = symbolTarget(checker.getSymbolAtLocation(node));
        if (id && id !== own && entityIds.has(id)) {
          const isType =
            ts.isTypeReferenceNode(p) || (ts.isQualifiedName(p) && p.right === node) || ts.isTypeQueryNode(p);
          addLink("Reference", own, id, { usage: isType ? "type" : "value" });
        }
      }
      ts.forEachChild(node, (c) => visit(c, own));
    };
    visit(sf, ctx.id);
    const fileNode = nodeById.get(ctx.id);
    if (fileNode?.data && ctx.external.size > 0) fileNode.data.external = [...ctx.external].sort();
  }

  // References that duplicate a call between the same pair add nothing.
  for (const [key, link] of linkMap) {
    if (link.type === "Reference" && linkMap.has(`Call\u0000${link.source_id}\u0000${link.target_id}`)) {
      linkMap.delete(key);
    }
  }

  const links = [...linkMap.values()].sort((a, b) => {
    const ka = `${a.type}\u0000${a.source_id}\u0000${a.target_id}`;
    const kb = `${b.type}\u0000${b.source_id}\u0000${b.target_id}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  // fan-in / fan-out over calls and value/type references (distinct counterparts).
  const fanIn = new Map<string, Set<string>>();
  const fanOut = new Map<string, Set<string>>();
  for (const l of links) {
    stats.links[l.type as LinkKind]++;
    if (l.type !== "Call" && l.type !== "Reference") continue;
    if (!fanIn.has(l.target_id)) fanIn.set(l.target_id, new Set());
    fanIn.get(l.target_id)?.add(l.source_id);
    if (!fanOut.has(l.source_id)) fanOut.set(l.source_id, new Set());
    fanOut.get(l.source_id)?.add(l.target_id);
  }
  for (const id of entityIds) {
    const d = nodeById.get(id)?.data;
    if (!d) continue;
    d.fanIn = fanIn.get(id)?.size ?? 0;
    d.fanOut = fanOut.get(id)?.size ?? 0;
  }

  stats.ms = Date.now() - t0;
  return { path: root, repo: repoId, generator: GENERATOR, nodes, links, stats };
}
