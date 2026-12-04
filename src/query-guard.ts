// Guard for cypher_read: the only path where a model-written query reaches a graph store.
// Backends run it read-only too, but read-only is not enough: both dialects can read files or
// URLs (LOAD CSV, LOAD FROM, table functions), install extensions or change settings without
// writing to the graph. The guard tokenizes the query in one left-to-right pass (so a string
// cannot hide code from it and code cannot hide in a "string") and then allows only:
//   - functions from an allow-list, procedures from an allow-list (schema listing),
//   - CALL { … } / CALL (x) { … } subqueries,
//   - no clause keyword that reaches outside the graph or writes,
//   - no `;`, no backslash anywhere, no adjacent quoted tokens (escape rules differ between
//     engines; refusing them keeps our tokenization identical to the engine's).

export class UnsafeQueryError extends Error {}

/** Procedures cypher_read may CALL (schema discovery only), lowercase. */
const ALLOWED_PROCEDURES = new Set([
  "db.labels",
  "db.relationshiptypes",
  "db.propertykeys",
  "db.schema.visualization",
  "db.schema.nodetypeproperties",
  "db.schema.reltypeproperties",
  "show_tables",
  "table_info",
]);

/** Functions cypher_read may call, lowercase (aggregation, scalar, list, string, graph). */
const ALLOWED_FUNCTIONS = new Set([
  "count",
  "sum",
  "avg",
  "min",
  "max",
  "collect",
  "coalesce",
  "tolower",
  "toupper",
  "lower",
  "upper",
  "size",
  "length",
  "label",
  "labels",
  "type",
  "id",
  "elementid",
  "keys",
  "properties",
  "nodes",
  "relationships",
  "rels",
  "startnode",
  "endnode",
  "head",
  "last",
  "tail",
  "range",
  "reverse",
  "abs",
  "ceil",
  "floor",
  "round",
  "sign",
  "sqrt",
  "tostring",
  "tointeger",
  "tofloat",
  "toboolean",
  "substring",
  "left",
  "right",
  "trim",
  "ltrim",
  "rtrim",
  "replace",
  "split",
  "concat",
  "exists",
  "any",
  "all",
  "none",
  "single",
  "reduce",
  "isempty",
  "list_contains",
  "starts_with",
  "ends_with",
  "contains",
]);

/** Words that may precede `(` without being a function call (patterns, grouping). */
const CLAUSE_WORDS = new Set([
  "MATCH",
  "OPTIONAL",
  "WHERE",
  "AND",
  "OR",
  "XOR",
  "NOT",
  "IN",
  "RETURN",
  "WITH",
  "UNWIND",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "AS",
  "DISTINCT",
  "BY",
  "SKIP",
  "LIMIT",
  "UNION",
  "ALL",
  "IS",
  "EXISTS",
  "COUNT",
  "STARTS",
  "ENDS",
  "CONTAINS",
  "YIELD",
  "EXPLAIN",
]);

/** Bare words refused anywhere (even as variable names): writes, I/O, admin, transactions. */
const FORBIDDEN_WORDS = new Set([
  "LOAD",
  "COPY",
  "INSTALL",
  "UNINSTALL",
  "UPDATE",
  "ATTACH",
  "DETACH",
  "EXPORT",
  "IMPORT",
  "USE",
  "CHECKPOINT",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "CREATE",
  "MERGE",
  "SET",
  "DELETE",
  "REMOVE",
  "DROP",
  "ALTER",
  "FOREACH",
  "PERIODIC",
  "TRANSACTIONS",
  "SHOW",
  "GRANT",
  "DENY",
  "REVOKE",
  "START",
  "STOP",
  "TERMINATE",
  "INSERT",
  "MACRO",
]);

const PUNCT = new Set([
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  ",",
  ".",
  ":",
  "|",
  "=",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "%",
  "^",
  "!",
]);
const MULTI_PUNCT = ["<>", "<=", ">=", "=~", "->", "<-", ".."];

type Kind = "ws" | "comment" | "string" | "quoted" | "param" | "number" | "word" | "punct";
type Token = { kind: Kind; text: string; start: number };

const TOKEN =
  /(\s+)|(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('[^'\n]*'|"[^"\n]*")|(`[^`\n]*`)|(\$[A-Za-z_]\w*)|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(<>|<=|>=|=~|->|<-|\.\.|[\s\S])/y;
const KINDS: Kind[] = ["ws", "comment", "string", "quoted", "param", "number", "word", "punct"];

export function tokenize(query: string): Token[] {
  const out: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < query.length) {
    const start = TOKEN.lastIndex;
    const m = TOKEN.exec(query) as RegExpExecArray; // the last alternative matches any character
    const i = m.findIndex((g, k) => k > 0 && g !== undefined) - 1;
    out.push({ kind: KINDS[i], text: m[0], start });
  }
  return out;
}

const fail = (msg: string): never => {
  throw new UnsafeQueryError(`cypher_read does not allow ${msg}`);
};

/** Throws UnsafeQueryError unless `query` stays inside the graph (see module comment). */
export function assertSafeReadQuery(query: string): void {
  if (query.includes("\\")) fail("backslashes");
  const all = tokenize(query);
  const t = all.filter((x) => x.kind !== "ws" && x.kind !== "comment");
  for (let i = 0; i < all.length - 1; i++) {
    const a = all[i];
    const b = all[i + 1];
    if ((a.kind === "string" || a.kind === "quoted") && b.kind === a.kind && a.text[0] === b.text[0]) {
      fail("adjacent quoted tokens");
    }
  }
  const skip = new Set<number>();
  for (let i = 0; i < t.length; i++) {
    if (skip.has(i)) continue;
    const tok = t[i];
    const prev = t[i - 1];
    const next = t[i + 1];
    if (tok.kind === "punct") {
      if (!PUNCT.has(tok.text) && !MULTI_PUNCT.includes(tok.text)) fail(`"${tok.text}"`);
      continue;
    }
    if (tok.kind === "quoted") {
      if (prev?.kind === "word" && prev.text.toUpperCase() === "CALL") fail("CALL of a quoted name");
      if (next?.text === "(" || next?.text === ".") fail(`${tok.text} as a function or namespace`);
      continue;
    }
    if (tok.kind !== "word") continue;
    const upper = tok.text.toUpperCase();
    const afterDotOrColon = prev?.kind === "punct" && (prev.text === "." || prev.text === ":");
    if (afterDotOrColon) {
      if (next?.text === "(") fail(`function ${prev ? t[i - 2]?.text : ""}.${tok.text}`);
      continue; // property, label or relationship type
    }
    if (FORBIDDEN_WORDS.has(upper)) fail(upper);
    if (upper === "CALL") {
      if (next?.text === "{" || next?.text === "(") continue; // subquery
      if (next?.kind !== "word") fail("CALL of this form");
      let j = i + 1;
      let name = t[j].text;
      while (t[j + 1]?.text === "." && t[j + 2]?.kind === "word") {
        name += `.${t[j + 2].text}`;
        j += 2;
      }
      if (!ALLOWED_PROCEDURES.has(name.toLowerCase())) fail(`CALL ${name}`);
      if (t[j + 1] && t[j + 1].text !== "(" && t[j + 1].kind !== "word") fail(`CALL ${name}${t[j + 1].text}`);
      for (let k = i + 1; k <= j; k++) skip.add(k);
      continue;
    }
    if (next?.text === "(" && !CLAUSE_WORDS.has(upper) && !ALLOWED_FUNCTIONS.has(tok.text.toLowerCase())) {
      fail(`function ${tok.text}`);
    }
  }
}
