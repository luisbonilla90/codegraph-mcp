import ts from "typescript";
import type { SourceFile } from "../../../contracts/repository.ts";
import { OrdinalCounter, isTestEntry, isTestPath } from "../index-common.ts";
import type { FileCtx, TsContext } from "./context.ts";
import { type EntityDecl, entityOf, unwrapExpression } from "./entities.ts";
import { fingerprinter, overloadsOf } from "./fingerprint.ts";
import { cyclomatic, fileMetrics, lineAt } from "./metrics.ts";

/** Pass 0: File and Folder nodes plus syntax errors; fills `ctx.files`. */
export function addFiles(ctx: TsContext, sources: SourceFile[]): void {
  const { builder, program } = ctx;
  // Fallback: a repo without any conventional entry file (mocha, node --test on test/foo.js) runs all its test files.
  const hasEntries = sources.some((f) => isTestEntry(f.rel));
  for (const file of sources) {
    const sf = program.getSourceFile(file.abs);
    if (!sf) continue;
    const { sha, loc } = fileMetrics(sf);
    const id = builder.addFile({
      rel: file.rel,
      sha,
      loc,
      isTest: isTestPath(file.rel),
      testEntry: hasEntries ? isTestEntry(file.rel) : isTestPath(file.rel),
    });
    ctx.files.push({ file, sf, id, external: new Set() });
    const diags = program.getSyntacticDiagnostics(sf);
    if (diags.length > 0) {
      builder.stats.syntaxErrors.push({
        file: file.rel,
        message: ts.flattenDiagnosticMessageText(diags[0].messageText, " "),
      });
    }
  }
}

/** Name prefix for the members of `const handlers = { create() {} }`. */
function objectLiteralPrefix(node: ts.Node, prefix: string): string {
  const objectName =
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    ts.isObjectLiteralExpression(unwrapExpression(node.initializer))
      ? node.name.text
      : undefined;
  return objectName ? (prefix ? `${prefix}.${objectName}` : objectName) : prefix;
}

type Found = { decl: EntityDecl; overloads: ts.Node[] };

/**
 * All entity declarations of a file, and the nodes each of them owns. Known before the first one is
 * added, because a container's fingerprint leaves the nested entities out.
 */
function findEntities(sf: ts.SourceFile): { found: Map<ts.Node, Found>; owned: Set<ts.Node> } {
  const found = new Map<ts.Node, Found>();
  const owned = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    const decl = entityOf(node);
    if (decl) {
      const overloads = overloadsOf(node);
      found.set(node, { decl, overloads });
      for (const n of [decl.rangeNode, ...overloads]) owned.add(n);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { found, owned };
}

/** Remembers a class or object-literal member as a candidate for calls on untyped receivers. */
function addMember(ctx: TsContext, name: string, id: string): void {
  const ids = ctx.members.get(name);
  if (ids) ids.push(id);
  else ctx.members.set(name, [id]);
}

/** Pass 1: entities of one file, in traversal order (ordinals depend on it). */
function discoverFile(ctx: TsContext, f: FileCtx): void {
  const { sf, file } = f;
  const ordinals = new OrdinalCounter();
  const { found, owned } = findEntities(sf);
  const fingerprint = fingerprinter(sf, owned);
  const visit = (node: ts.Node, parentId: string, prefix: string): void => {
    const entity = found.get(node);
    if (!entity) {
      const childPrefix = objectLiteralPrefix(node, prefix);
      ts.forEachChild(node, (c) => visit(c, parentId, childPrefix));
      return;
    }
    const { decl, overloads } = entity;
    const qname = prefix ? `${prefix}.${decl.name}` : decl.name;
    const id = ctx.builder.addEntity({
      fileRel: file.rel,
      fileId: f.id,
      parentId,
      kind: decl.kind,
      name: decl.name,
      qname,
      ordinal: ordinals.next(decl.kind, qname),
      start: lineAt(sf, decl.rangeNode.getStart(sf)),
      end: lineAt(sf, decl.rangeNode.end),
      cc:
        decl.body !== undefined || decl.kind === "Function" || decl.kind === "Method"
          ? cyclomatic(decl.body)
          : undefined,
      ...fingerprint(decl, overloads),
    });
    if (decl.kind === "Method" && !isTestPath(file.rel)) addMember(ctx, decl.name, id);
    for (const d of decl.declNodes) ctx.declToId.set(d, id);
    ctx.ownerOf.set(node, id);
    ts.forEachChild(node, (c) => visit(c, id, qname));
  };
  visit(sf, f.id, "");
}

export function discoverEntities(ctx: TsContext): void {
  for (const f of ctx.files) discoverFile(ctx, f);
}
