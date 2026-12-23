import ts from "typescript";
import { type Fingerprint, fingerprintOf } from "../index-common.ts";
import { type EntityDecl, propertyNameText } from "./entities.ts";

// Signature and body hashes of one entity, over a normalised token stream (the text is never kept):
// an open/close marker around every node plus its tokens. Layout, comments, semicolons, commas,
// string quote style and redundant parentheses do not count. SyntaxKind numbers are never emitted
// (they change between TypeScript versions).

const OPEN = "\u0001";
const CLOSE = "\u0002";

/** Bodyless overload signatures directly preceding the implementation `node` (same name, same parent). */
export function overloadsOf(node: ts.Node): ts.Node[] {
  const name = overloadName(node);
  if (name === undefined || !(node as ts.FunctionLikeDeclaration).body) return [];
  const parent = node.parent as unknown as { statements?: ts.NodeArray<ts.Node>; members?: ts.NodeArray<ts.Node> };
  const siblings: readonly ts.Node[] = parent.statements ?? parent.members ?? [];
  const found: ts.Node[] = [];
  for (let i = siblings.indexOf(node) - 1; i >= 0; i--) {
    const prev = siblings[i] as ts.FunctionLikeDeclaration;
    if (prev.kind !== node.kind || prev.body || overloadName(prev) !== name) break;
    if (ts.getCombinedModifierFlags(prev) & ts.ModifierFlags.Abstract) break;
    found.unshift(prev);
  }
  return found;
}

function overloadName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node)) return node.name?.text ?? "default";
  if (ts.isMethodDeclaration(node)) return propertyNameText(node.name);
  return ts.isConstructorDeclaration(node) ? "constructor" : undefined;
}

/** JSX text as React reads it: lines trimmed where they break and joined by one space. */
function jsxText(text: string): string {
  const lines = text.split(/\r\n|\n|\r/);
  const last = lines.length - 1;
  return lines
    .map((line, i) => {
      let out = line;
      if (i > 0) out = out.replace(/^[ \t]+/, "");
      if (i < last) out = out.replace(/[ \t]+$/, "");
      return out;
    })
    .filter(Boolean)
    .join(" ");
}

/** The text a JSX child renders, when it is plain text: formatters rewrite spaces as `{" "}`. */
function renderedText(node: ts.Node): string | undefined {
  if (ts.isJsxText(node)) return jsxText(node.text);
  if (!ts.isJsxExpression(node) || !node.expression || !ts.isStringLiteral(node.expression)) return undefined;
  return node.expression.text;
}

/** Nodes that are pure layout: stray semicolons, comment-only JSX braces, line breaks between JSX tags. */
function isNoise(node: ts.Node, parent: ts.Node): boolean {
  if (ts.isEmptyStatement(node)) return "statements" in parent;
  if (ts.isJsxExpression(node)) return !node.expression;
  if (ts.isJsxText(node)) return jsxText(node.text) === "";
  return ts.isSemicolonClassElement(node);
}

/** The child that stands for `node` when `node` only groups it. */
function transparent(node: ts.Node): ts.Node | undefined {
  if (ts.isParenthesizedExpression(node)) {
    // `(a?.b).c` ends the optional chain: there the parentheses do matter.
    return node.expression.flags & ts.NodeFlags.OptionalChain ? undefined : node.expression;
  }
  if (ts.isParenthesizedTypeNode(node)) return node.type;
  if ((ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) && node.types.length === 1) return node.types[0];
  return undefined;
}

/**
 * Punctuation between the children of `parent` that carries no meaning; `leading` marks the gap before
 * the first child.
 */
function isLayoutToken(parent: ts.Node, token: ts.SyntaxKind, leading: boolean): boolean {
  switch (token) {
    case ts.SyntaxKind.CommaToken:
      return parent.kind !== ts.SyntaxKind.CommaToken;
    case ts.SyntaxKind.SemicolonToken:
      return !ts.isForStatement(parent);
    case ts.SyntaxKind.OpenParenToken:
    case ts.SyntaxKind.CloseParenToken:
      return ts.isArrowFunction(parent);
    // Only the optional leading one: between members it tells a union from an intersection.
    case ts.SyntaxKind.BarToken:
      return leading && ts.isUnionTypeNode(parent);
    case ts.SyntaxKind.AmpersandToken:
      return leading && ts.isIntersectionTypeNode(parent);
    default:
      return false;
  }
}

type Streams = { sig: string[]; body: string[]; entity: ts.Node; bodyNode?: ts.Node };

/**
 * Fingerprinter of one file. `nested` holds the nodes that belong to other entities (their ranges
 * and overload signatures): they are left out entirely, so editing them never modifies a container.
 */
export function fingerprinter(sf: ts.SourceFile, nested: ReadonlySet<ts.Node>) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, sf.languageVariant);
  const raw = (node: ts.Node): string => sf.text.slice(node.getStart(sf), node.end).replaceAll("\r\n", "\n");

  // A field of the class being fingerprinted: its initialiser is body. Not so for a property that is
  // itself the entity (`foo = (a) => a`), where only the function body is.
  const isMemberField = (node: ts.Node, s: Streams): node is ts.PropertyDeclaration =>
    node !== s.entity && ts.isPropertyDeclaration(node);

  // Punctuation and keywords are not child nodes: scan the gaps between the children.
  const gap = (parent: ts.Node, from: number, to: number, out: string[], field: boolean): void => {
    if (to <= from) return;
    scanner.setText(sf.text, from, to - from);
    for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFileToken; t = scanner.scan()) {
      // The `=` of a field belongs to its initialiser, which goes to the body.
      const initialiser = field && t === ts.SyntaxKind.EqualsToken;
      if (!initialiser && !isLayoutToken(parent, t, from === parent.pos)) out.push(scanner.getTokenText());
    }
  };

  const children = (node: ts.Node, out: string[], s: Streams): void => {
    const field = out === s.sig && isMemberField(node, s) ? node : undefined;
    let pos = node.pos;
    // Adjacent pieces of JSX text are one text, however they were split.
    const inJsx = ts.isJsxElement(node) || ts.isJsxFragment(node);
    let text = "";
    const flush = (): void => {
      if (text) out.push(OPEN, `t${JSON.stringify(text)}`, CLOSE);
      text = "";
    };
    ts.forEachChild(node, (child) => {
      gap(node, pos, child.pos, out, field !== undefined);
      pos = Math.max(pos, child.end);
      if (nested.has(child) || isNoise(child, node)) return;
      const piece = inJsx ? renderedText(child) : undefined;
      if (piece !== undefined) {
        text += piece;
        return;
      }
      flush();
      if (field && child === field.initializer) {
        s.body.push(propertyNameText(field.name), "=");
        walk(child, s.body, s);
      } else {
        walk(child, out, s);
      }
    });
    gap(node, pos, node.end, out, field !== undefined);
  };

  const content = (node: ts.Node, out: string[], s: Streams): void => {
    switch (node.kind) {
      case ts.SyntaxKind.Identifier:
      case ts.SyntaxKind.PrivateIdentifier:
        out.push((node as ts.Identifier).text);
        break;
      case ts.SyntaxKind.StringLiteral:
        out.push(`s${JSON.stringify((node as ts.StringLiteral).text)}`);
        break;
      case ts.SyntaxKind.NumericLiteral:
      case ts.SyntaxKind.BigIntLiteral:
      case ts.SyntaxKind.RegularExpressionLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
        out.push(raw(node));
        break;
      default:
        children(node, out, s);
    }
  };

  const walk = (node: ts.Node, into: string[], s: Streams): void => {
    const out = node === s.bodyNode || ts.isClassStaticBlockDeclaration(node) ? s.body : into;
    const inner = transparent(node);
    if (inner) {
      walk(inner, out, s);
      return;
    }
    out.push(OPEN);
    content(node, out, s);
    out.push(CLOSE);
  };

  return (decl: EntityDecl, overloads: ts.Node[]): Fingerprint => {
    const bodyNode = decl.kind === "Namespace" ? (decl.rangeNode as ts.ModuleDeclaration).body : decl.body;
    const s: Streams = { sig: [], body: [], entity: decl.rangeNode, bodyNode };
    for (const node of [...overloads, decl.rangeNode]) walk(node, s.sig, s);
    // A class always has a body (its field initialisers and static blocks), possibly empty.
    return fingerprintOf(s.sig, decl.kind === "Class" || bodyNode ? s.body : undefined);
  };
}
