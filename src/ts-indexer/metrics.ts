import { createHash } from "node:crypto";
import ts from "typescript";
import { startsEntity } from "./entities.ts";

/** Content hash (16 hex) and line count of a source file; the text itself is never stored. */
export function fileMetrics(sf: ts.SourceFile): { sha: string; loc: number } {
  return {
    sha: createHash("sha256").update(sf.text).digest("hex").slice(0, 16),
    loc: sf.getLineAndCharacterOfPosition(sf.end).line + 1,
  };
}

/** 0-based line of `pos`. */
export function lineAt(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line;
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
