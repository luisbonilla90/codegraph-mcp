import type { Node, TreeCursor } from "web-tree-sitter";
import { type Fingerprint, fingerprintOf } from "../index-common.ts";

// Signature and body hashes of one Python def or class over its syntax tree: the types of the named
// nodes with open/close markers, plus leaf text (the source itself is never kept). Comments, line
// continuations, commas, semicolons, quote style and redundant parentheses do not count. Nested
// defs and classes, with their decorators, are entities of their own and are left out.

const OPEN = "\u0001";
const CLOSE = "\u0002";

const LAYOUT = new Set(["comment", "line_continuation", ",", ";"]);
/** Nodes taken as raw text: part of it is not covered by child nodes. */
const RAW = new Set(["string_content", "format_specifier"]);
const QUOTED = new Set(["string_start", "string_end"]);
// Formatters add and remove these parentheses when they wrap lines.
const OPTIONAL_PARENS = new Set([
  "tuple",
  "tuple_pattern",
  "import_from_statement",
  "future_import_statement",
  "with_clause",
]);
/** The same tuple written with or without its parentheses. */
const SAME_AS = new Map([
  ["tuple", "expression_list"],
  ["tuple_pattern", "pattern_list"],
]);

type Kind = { type: string; named: boolean };

// By type id (there is one grammar): asking the cursor is a WASM call that costs more than the id.
const kinds = new Map<number, Kind>();

function kindOf(cursor: TreeCursor): Kind {
  const id = cursor.nodeTypeId;
  let kind = kinds.get(id);
  if (!kind) {
    kind = { type: cursor.nodeType, named: cursor.nodeIsNamed };
    kinds.set(id, kind);
  }
  return kind;
}

/** A def or class below the root, other than the one the root decorates. */
function isNested(cursor: TreeCursor, type: string): boolean {
  if (type === "decorated_definition") return true;
  return (type === "function_definition" || type === "class_definition") && cursor.currentFieldName !== "definition";
}

/** Changing the quotes of a string adds or drops the backslash before a quote inside it. */
const unescapeQuotes = (text: string): string =>
  text.replace(/\\([\\'"])/g, (pair, char) => (char === "\\" ? pair : char));

/** Formatters re-indent and trim docstrings. */
const docText = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();

/** `(x) = y`: parentheses around one target, not a tuple. */
function isGroupedTarget(cursor: TreeCursor): boolean {
  const node = cursor.currentNode;
  return node.namedChildCount === 1 && !node.children.some((c) => c?.type === ",");
}

/** `node` is the whole entity: the decorated definition when it has decorators. */
export function pyFingerprint(node: Node): Fingerprint {
  const cursor = node.walk();
  const sig: string[] = [];
  const body: string[] = [];

  /** Visits the children of the current node; false when it has none. */
  const children = (out: string[], grouping: boolean, parent = ""): boolean => {
    if (!cursor.gotoFirstChild()) return false;
    do {
      const kind = kindOf(cursor);
      const { type } = kind;
      if (LAYOUT.has(type) || isNested(cursor, type) || (grouping && (type === "(" || type === ")"))) continue;
      visit(kind, out, parent);
    } while (cursor.gotoNextSibling());
    cursor.gotoParent();
    return true;
  };

  // `parent` is only tracked down a bare string statement, to recognise docstrings.
  const visit = ({ type, named }: Kind, into: string[], parent: string): void => {
    const out = type === "block" ? body : into;
    if (!named) {
      out.push(type);
      return;
    }
    if (type === "parenthesized_expression" || (type === "tuple_pattern" && isGroupedTarget(cursor))) {
      children(out, true);
      return;
    }
    out.push(OPEN + (SAME_AS.get(type) ?? type));
    const docstring = type === "string" && parent === "expression_statement";
    const inside = docstring ? "docstring" : type === "expression_statement" ? type : "";
    if (QUOTED.has(type)) out.push(cursor.nodeText.replaceAll("'", '"'));
    else if (RAW.has(type) || !children(out, OPTIONAL_PARENS.has(type), inside)) {
      let text = cursor.nodeText.replaceAll("\r\n", "\n");
      if (type === "string_content") text = unescapeQuotes(text);
      out.push(parent === "docstring" && type === "string_content" ? docText(text) : text);
    }
    out.push(CLOSE);
  };

  visit(kindOf(cursor), sig, "");
  cursor.delete();
  return fingerprintOf(sig, body);
}
