import ts from "typescript";
import { stableId } from "../index-common.ts";
import type { FileCtx, TsContext } from "./context.ts";
import { isDeclarationName, moduleExportsValues, propertyNameText, unwrapExpression } from "./entities.ts";
import { lineAt } from "./metrics.ts";
import { STANDARD_NAMES } from "./standard-names.ts";

/** True when `sym` is an import binding of a module that is not an indexed file. */
export function isExternalImport(ctx: TsContext, sym: ts.Symbol): boolean {
  return (sym.declarations ?? []).some((d) => {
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
    return !ctx.resolve(spec.text, d.getSourceFile().fileName).file;
  });
}

/** Entity id a symbol resolves to (through aliases and overloads), or whether it is external. */
export function symbolTarget(ctx: TsContext, sym: ts.Symbol | undefined): { id?: string; external: boolean } {
  if (!sym) return { external: false };
  if (isExternalImport(ctx, sym)) return { external: true };
  let s = sym;
  if (s.flags & ts.SymbolFlags.Alias) {
    try {
      s = ctx.checker.getAliasedSymbol(s);
    } catch {
      return { external: false };
    }
  }
  const decls = s.declarations ?? [];
  for (const d of decls) {
    const id = ctx.declToId.get(d);
    if (id) return { id, external: false };
  }
  // Overloads / ambient signatures: map to the implementation in the same symbol.
  for (const d of decls) {
    if (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isConstructorDeclaration(d)) {
      const impl = decls.find((x) => ctx.declToId.has(x));
      if (impl) return { id: ctx.declToId.get(impl), external: false };
    }
  }
  const external = decls.length > 0 && decls.every((d) => !ctx.byAbs.has(d.getSourceFile().fileName));
  return { external };
}

/** Marks entities exported by each file (ES exports and CommonJS `module.exports`). */
export function markExports(ctx: TsContext): void {
  const { checker, builder } = ctx;
  for (const f of ctx.files) {
    const markExported = (sym: ts.Symbol | undefined) => builder.markExported(symbolTarget(ctx, sym).id, f.id);
    const fileSym = checker.getSymbolAtLocation(f.sf);
    for (const exp of fileSym ? checker.getExportsOfModule(fileSym) : []) markExported(exp);
    // CommonJS `module.exports = { a, b: c }` / `module.exports = name`: the checker exposes these
    // as a single `export=` symbol, so mark the referenced local entities explicitly.
    for (const value of moduleExportsValues(f.sf)) {
      markExported(
        ts.isShorthandPropertyAssignment(value.parent)
          ? checker.getShorthandAssignmentValueSymbol(value.parent)
          : checker.getSymbolAtLocation(value),
      );
    }
  }
}

/** Per-file state of the edge pass. */
type Scope = { ctx: TsContext; f: FileCtx; handled: Set<ts.Node> };

function calleeNode(expr: ts.Expression): ts.Node | undefined {
  const e = unwrapExpression(expr);
  if (ts.isIdentifier(e)) return e;
  if (ts.isPropertyAccessExpression(e)) return e.name;
  if (e.kind === ts.SyntaxKind.SuperKeyword) return e;
  return undefined;
}

const nodeLine = (s: Scope, n: ts.Node) => lineAt(s.f.sf, n.getStart(s.f.sf));

/** `ns.fn()` / `pkg.a.b()` where the leftmost name is an external import. */
function receiverIsExternal(s: Scope, expr: ts.Expression): boolean {
  let e = unwrapExpression(expr);
  while (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e) || ts.isElementAccessExpression(e)) {
    e = unwrapExpression(e.expression);
  }
  if (!ts.isIdentifier(e)) return false;
  const sym = s.ctx.checker.getSymbolAtLocation(e);
  return sym ? symbolTarget(s.ctx, sym).external : false;
}

function recordImport(s: Scope, spec: string, at: ts.Node, extra: Record<string, unknown> = {}): void {
  const { ctx, f } = s;
  const mode = ts.isStringLiteralLike(at) ? ts.getModeForUsageLocation(f.sf, at, ctx.options) : undefined;
  const r = ctx.resolve(spec, f.file.abs, mode);
  if (r.file) {
    const targetId = stableId(ctx.repoId, "File", r.file.rel);
    if (targetId !== f.id) ctx.builder.addLink("Import", f.id, targetId, extra);
  } else if (r.external) {
    f.external.add(r.external);
  } else {
    ctx.builder.stats.unresolvedImports++;
  }
}

function visitImportLike(s: Scope, node: ts.Node): void {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const spec = node.moduleSpecifier;
    if (spec && ts.isStringLiteral(spec)) {
      const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : node.isTypeOnly;
      recordImport(s, spec.text, spec, typeOnly ? { typeOnly: true } : {});
    }
  } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    const e = node.moduleReference.expression;
    if (ts.isStringLiteral(e)) recordImport(s, e.text, e);
  }
}

/** Methods overriding a base-class member: callers of the base method may dispatch here. */
function recordOverrides(s: Scope, node: ts.ClassLikeDeclaration, t: ts.ExpressionWithTypeArguments): void {
  const { ctx } = s;
  const baseType = ctx.checker.getTypeAtLocation(t);
  for (const member of node.members) {
    const memberId = ctx.declToId.get(member);
    if (!memberId || !member.name || ts.isConstructorDeclaration(member)) continue;
    const prop = baseType.getProperty(propertyNameText(member.name));
    const baseId = prop?.declarations?.map((d) => ctx.declToId.get(d)).find(Boolean);
    if (baseId && baseId !== memberId) ctx.builder.addLink("Override", memberId, baseId);
  }
}

function visitHeritage(s: Scope, node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration): void {
  const { ctx } = s;
  const selfId = ctx.ownerOf.get(node) ?? ctx.declToId.get(node);
  for (const clause of node.heritageClauses ?? []) {
    const type =
      clause.token === ts.SyntaxKind.ImplementsKeyword && !ts.isInterfaceDeclaration(node)
        ? "Implementation"
        : "Inheritance";
    for (const t of clause.types) {
      const target = calleeNode(t.expression);
      if (!target) continue;
      s.handled.add(target);
      const { id } = symbolTarget(ctx, ctx.checker.getSymbolAtLocation(target));
      if (id && selfId) ctx.builder.addLink(type, selfId, id);
      if (clause.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node)) recordOverrides(s, node, t);
    }
  }
}

/** More members than this share the name: the link would be noise. */
const MAX_CANDIDATES = 8;

/** Unresolved `x.name()`: a MayCall link to every repo member called `name`. */
function recordMayCall(s: Scope, node: ts.CallExpression, own: string): void {
  const callee = unwrapExpression(node.expression);
  if (!ts.isPropertyAccessExpression(callee) || STANDARD_NAMES.has(callee.name.text)) return;
  const ids = s.ctx.members.get(callee.name.text) ?? [];
  if (ids.length > MAX_CANDIDATES) return;
  const data = { line: nodeLine(s, node), candidates: ids.length };
  for (const id of ids) s.ctx.builder.addLink("MayCall", own, id, data);
}

function visitCall(s: Scope, node: ts.CallExpression | ts.NewExpression, own: string): void {
  const { ctx } = s;
  const callee = unwrapExpression(node.expression);
  const firstArg = (node.arguments ?? ts.factory.createNodeArray())[0];
  if (
    ts.isCallExpression(node) &&
    ((ts.isIdentifier(callee) && callee.text === "require") || callee.kind === ts.SyntaxKind.ImportKeyword) &&
    firstArg &&
    ts.isStringLiteralLike(firstArg)
  ) {
    recordImport(s, firstArg.text, firstArg, { dynamic: callee.kind === ts.SyntaxKind.ImportKeyword });
    return;
  }
  const target = calleeNode(node.expression);
  if (!target) return;
  s.handled.add(target);
  const { id, external } = symbolTarget(ctx, ctx.checker.getSymbolAtLocation(target));
  if (id) {
    ctx.builder.addLink("Call", own, id, {
      line: nodeLine(s, node),
      ...(ts.isNewExpression(node) ? { new: true } : {}),
    });
  } else if (external || receiverIsExternal(s, node.expression)) ctx.builder.stats.externalCalls++;
  else {
    ctx.builder.stats.unresolvedCalls++;
    if (ts.isCallExpression(node)) recordMayCall(s, node, own);
  }
}

function visitJsx(s: Scope, node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, own: string): void {
  const target = calleeNode(node.tagName as ts.Expression);
  if (!target) return;
  s.handled.add(target);
  const { id } = symbolTarget(s.ctx, s.ctx.checker.getSymbolAtLocation(target));
  if (id) s.ctx.builder.addLink("Call", own, id, { line: nodeLine(s, node), jsx: true });
}

/** Values passed around (callbacks, handler maps, `this.handle`) and type uses. */
function visitIdentifier(s: Scope, node: ts.Identifier, own: string): void {
  const p = node.parent;
  const { id } = symbolTarget(s.ctx, s.ctx.checker.getSymbolAtLocation(node));
  if (id && id !== own && s.ctx.builder.entityIds.has(id)) {
    const isType = ts.isTypeReferenceNode(p) || (ts.isQualifiedName(p) && p.right === node) || ts.isTypeQueryNode(p);
    s.ctx.builder.addLink("Reference", own, id, { usage: isType ? "type" : "value" });
  }
}

/** One traversal per file; the order of the checks below is part of the output contract. */
function visitNode(s: Scope, node: ts.Node, owner: string): void {
  const own = s.ctx.ownerOf.get(node) ?? owner;
  visitImportLike(s, node);
  if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node)) visitHeritage(s, node);
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) visitCall(s, node, own);
  else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) visitJsx(s, node, own);
  else if (ts.isIdentifier(node) && !s.handled.has(node) && !isDeclarationName(node)) visitIdentifier(s, node, own);
  ts.forEachChild(node, (c) => visitNode(s, c, own));
}

/** Pass 2: calls, references, heritage and imports. */
export function collectEdges(ctx: TsContext): void {
  for (const f of ctx.files) {
    visitNode({ ctx, f, handled: new Set() }, f.sf, f.id);
    ctx.builder.setExternal(f.id, f.external);
  }
}
