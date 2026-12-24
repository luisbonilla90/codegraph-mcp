import ts from "typescript";
import type { EntityKind } from "../../../contracts/graph.ts";

const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef", "observer", "useCallback"]);

export function propertyNameText(name: ts.PropertyName | ts.BindingName): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    return name.text;
  if (ts.isComputedPropertyName(name)) {
    const e = name.expression;
    return ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) ? e.text : `[${e.getText()}]`;
  }
  return name.getText();
}

export function unwrapExpression(e: ts.Expression): ts.Expression {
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
export function moduleExportsValues(sf: ts.SourceFile): ts.Identifier[] {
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
export function startsEntity(node: ts.Node): boolean {
  if (entityOf(node)) return true;
  const p = node.parent;
  return Boolean(
    p && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && entityOf(p)?.declNodes.includes(node),
  );
}

export type EntityDecl = {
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
export function entityOf(node: ts.Node): EntityDecl | undefined {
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
export function isDeclarationName(id: ts.Node): boolean {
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
