import type { Node } from "web-tree-sitter";
import type { EntityKind } from "../../../contracts/graph.ts";
import type { ClassInfo, PyScope } from "./calls.ts";

// The receiver types the code states: annotations, constructor calls and `with`. There is no flow
// analysis: a name has one class in its whole function (an attribute, in its whole class) or none,
// and any binding that is not understood means none. A missing link is better than a wrong one.

/** One binding of a variable or `self` attribute; `at` is the scope its names are written in. */
export type Source =
  | { t: "ann" | "new" | "hint" | "with"; at: PyScope; chain: string[] }
  | { t: "var"; at: PyScope; name: string }
  | { t: "none" }
  | { t: "unknown" };

/** What stands before `.m()`: a name, `self.attr` / `cls.attr`, or a `Chain()` call. */
export type Receiver = { name: string } | { self: string; attr: string } | { ctor: string[] };

const UNKNOWN: Source = { t: "unknown" };

/** `a`, `a.b.c` as segments; undefined for anything that is not a plain dotted name. */
export function chainOf(n: Node | null): string[] | undefined {
  if (!n) return undefined;
  if (n.type === "identifier") return [n.text];
  if (n.type !== "attribute") return undefined;
  const obj = chainOf(n.childForFieldName("object"));
  const attr = n.childForFieldName("attribute")?.text;
  return obj && attr ? [...obj, attr] : undefined;
}

const children = (n: Node): Node[] => n.namedChildren.filter((c): c is Node => c !== null && c.type !== "comment");

const isSelfName = (name: string | undefined): name is string => name === "self" || name === "cls";

export function receiverOf(obj: Node | null): Receiver | undefined {
  if (!obj) return undefined;
  if (obj.type === "identifier") return { name: obj.text };
  if (obj.type === "call") {
    const ctor = chainOf(obj.childForFieldName("function"));
    return ctor && { ctor };
  }
  const chain = chainOf(obj);
  return chain?.length === 2 && isSelfName(chain[0]) ? { self: chain[0], attr: chain[1] } : undefined;
}

// --- annotations -----------------------------------------------------------------------------

const DOTTED = /^\s*([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*$/;
const OPTIONAL = /^\s*(?:\w+\.)?Optional\[([^[\]]*)\]\s*$/;

const unquote = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, "$2");

/** A string annotation: `X`, `X | None`, `None | X` or `Optional[X]`. */
function textChain(text: string): string[] | undefined {
  const optional = OPTIONAL.exec(text);
  if (optional) return textChain(unquote(optional[1]));
  const parts = text.split("|").filter((p) => p.trim() !== "None");
  const name = parts.length === 1 ? DOTTED.exec(parts[0])?.[1] : undefined;
  return name?.split(".").map((s) => s.trim());
}

/** The class an annotation names, allowing `| None`, `Optional[...]` and quotes; nothing else. */
function annotationChain(n: Node | null | undefined): string[] | undefined {
  if (!n) return undefined;
  switch (n.type) {
    case "type":
    case "parenthesized_expression":
      return annotationChain(children(n)[0]);
    case "identifier":
    case "attribute":
      return chainOf(n);
    case "string": {
      const content = children(n).find((c) => c.type === "string_content")?.text;
      return content === undefined ? undefined : textChain(content);
    }
    case "binary_operator":
    case "union_type": {
      const sides = children(n).filter((c) => c.text !== "None");
      const isUnion = n.type === "union_type" || n.childForFieldName("operator")?.text === "|";
      return isUnion && sides.length === 1 ? annotationChain(sides[0]) : undefined;
    }
    case "generic_type":
    case "subscript": {
      const [head, ...args] = children(n);
      if (chainOf(head)?.at(-1) !== "Optional") return undefined;
      const inner = args[0]?.type === "type_parameter" ? children(args[0]) : args;
      return inner.length === 1 ? annotationChain(inner[0]) : undefined;
    }
    default:
      return undefined;
  }
}

const annotated = (type: Node, at: PyScope): Source => {
  const chain = annotationChain(type);
  return chain ? { t: "ann", at, chain } : UNKNOWN;
};

// --- bindings ----------------------------------------------------------------------------------

function add(map: Map<string, Source[]>, name: string, source: Source): void {
  const list = map.get(name);
  if (list) list.push(source);
  else map.set(name, [source]);
}

/**
 * The class whose instance (or class object) `name` is in `scope`: the first parameter of the
 * nearest method around it, unless something else binds the name.
 */
function selfClass(scope: PyScope, name: string): ClassInfo | undefined {
  for (let s: PyScope | undefined = scope; s; s = s.parent) {
    if (s.kind === "class" && s !== scope) continue;
    if (s.vars.has(name) || s.table.has(name)) {
      return s.selfName === name && s.vars.get(name)?.length === 1 ? s.parent?.cls : undefined;
    }
  }
  return undefined;
}

const PATTERNS = new Set([
  "pattern_list",
  "tuple_pattern",
  "list_pattern",
  "list_splat_pattern",
  "tuple",
  "list",
  "list_splat",
  "expression_list",
  "parenthesized_expression",
  "as_pattern_target",
]);

/** Binds a target: a name or `self.x`; every name inside a pattern gets an unknown value. */
function bind(target: Node | null | undefined, scope: PyScope, source: Source = UNKNOWN): void {
  if (!target) return;
  if (target.type === "identifier") {
    // Only an attribute takes the type of a variable (`self.x = x`); `y = x` is not followed.
    add(scope.vars, target.text, source.t === "var" ? UNKNOWN : source);
  } else if (target.type === "attribute") {
    const chain = chainOf(target);
    const cls = chain?.length === 2 && isSelfName(chain[0]) ? selfClass(scope, chain[0]) : undefined;
    if (cls && chain) add(cls.attrs, chain[1], source);
  } else if (PATTERNS.has(target.type)) {
    const parts = children(target);
    // `(x)` and `as x` wrap one target; anything longer is unpacking.
    const single = parts.length === 1 && target.type === "as_pattern_target";
    for (const p of parts) bind(p, scope, single ? source : UNKNOWN);
  }
}

function valueSource(value: Node, at: PyScope): Source {
  if (value.type === "none") return { t: "none" };
  if (value.type === "identifier") return { t: "var", at, name: value.text };
  const chain = value.type === "call" ? chainOf(value.childForFieldName("function")) : undefined;
  return chain ? { t: "new", at, chain } : UNKNOWN;
}

function assignment(node: Node, scope: PyScope): void {
  const left = node.childForFieldName("left");
  const type = node.childForFieldName("type");
  let value = node.childForFieldName("right");
  while (value?.type === "assignment") value = value.childForFieldName("right");
  if (!type) {
    bind(left, scope, value ? valueSource(value, scope) : UNKNOWN);
    return;
  }
  bind(left, scope, annotated(type, scope));
  // The annotation states the type; a visible constructor of another class contradicts it.
  const source = value ? valueSource(value, scope) : undefined;
  if (source?.t === "new") bind(left, scope, { ...source, t: "hint" });
}

/** `with C() as x`; any other `as` (except clauses, `async with`) is unknown. */
function asPattern(node: Node, scope: PyScope): void {
  const alias = node.childForFieldName("alias");
  if (!alias) return; // a `case ... as x`, handled with its clause
  const item = node.parent?.type === "with_item" ? node.parent : undefined;
  const statement = item?.parent?.parent;
  const value = children(node)[0];
  const sync = statement !== undefined && statement !== null && statement.children[0]?.type !== "async";
  const source = sync && value ? valueSource(value, scope) : UNKNOWN;
  bind(alias, scope, source.t === "new" ? { ...source, t: "with" } : UNKNOWN);
}

/** Capture names of a `case` pattern. */
function captures(node: Node, scope: PyScope): void {
  for (const c of children(node)) {
    const parts = c.type === "dotted_name" ? children(c) : [];
    if (c.type === "identifier" && node.type !== "keyword_pattern") bind(c, scope);
    else if (parts.length === 1 && node.type !== "class_pattern") bind(parts[0], scope);
    else captures(c, scope);
  }
}

/** `global x` / `nonlocal x`: the name is rebound from elsewhere, here and in every outer scope. */
function rebound(node: Node, scope: PyScope): void {
  for (const name of children(node)) {
    for (let s: PyScope | undefined = scope; s; s = s.parent) add(s.vars, name.text, UNKNOWN);
  }
}

const BINDERS: Record<string, (node: Node, scope: PyScope) => void> = {
  assignment,
  augmented_assignment: (n, s) => bind(n.childForFieldName("left"), s),
  for_statement: (n, s) => bind(n.childForFieldName("left"), s),
  for_in_clause: (n, s) => bind(n.childForFieldName("left"), s),
  named_expression: (n, s) => bind(n.childForFieldName("name"), s),
  as_pattern: asPattern,
  case_clause: (n, s) => {
    for (const p of children(n)) if (p.type === "case_pattern") captures(p, s);
  },
  delete_statement: (n, s) => {
    for (const target of children(n)) bind(target, s);
  },
  global_statement: rebound,
  nonlocal_statement: rebound,
  lambda: (n, s) => {
    const params = n.childForFieldName("parameters");
    for (const p of params ? children(params) : []) {
      const name = paramName(p);
      if (name) add(s.vars, name, UNKNOWN);
    }
  },
};

/** Records what `node` binds in `scope`, if anything. */
export function collectBinding(node: Node, scope: PyScope): void {
  if (Object.hasOwn(BINDERS, node.type)) BINDERS[node.type](node, scope);
}

/** The name a parameter node declares. */
function paramName(p: Node): string | undefined {
  if (p.type === "identifier") return p.text;
  const named = p.childForFieldName("name") ?? children(p)[0];
  if (named?.type === "identifier") return named.text;
  return named ? children(named)[0]?.text : undefined; // *args: T, **kw: T
}

/** Parameters of `fn`; their annotations are written in the scope around the def. */
export function collectParams(params: Node | null, fn: PyScope, around: PyScope): void {
  for (const p of params ? children(params) : []) {
    const name = paramName(p);
    if (!name) continue;
    const type = p.childForFieldName("type");
    const starred = p.type === "typed_parameter" && children(p)[0]?.type !== "identifier";
    add(fn.vars, name, type && !starred ? annotated(type, around) : UNKNOWN);
  }
}

// --- methods -----------------------------------------------------------------------------------

const PROPERTY = /(property|setter|getter|deleter)$/;

/** Every `return` gives back `self`, at least one exists, and the def is not a generator. */
function returnsSelf(body: Node, self: string): boolean {
  let returns = 0;
  const visit = (node: Node): boolean =>
    children(node).every((c) => {
      if (c.type === "function_definition" || c.type === "class_definition" || c.type === "lambda") return true;
      if (c.type === "yield") return false;
      if (c.type !== "return_statement") return visit(c);
      returns++;
      return children(c)[0]?.text === self;
    });
  return visit(body) && returns > 0;
}

/** What a method means for typing: its `self` name, whether it is a property, what `with` gives. */
export function noteMethod(cls: ClassInfo, id: string, fn: PyScope, node: Node, outer: Node): void {
  const decorators = (outer === node ? [] : children(outer))
    .filter((d) => d.type === "decorator")
    .map((d) => {
      const expr = children(d)[0];
      return chainOf(expr?.type === "call" ? expr.childForFieldName("function") : (expr ?? null))?.at(-1) ?? "";
    });
  if (decorators.some((d) => PROPERTY.test(d))) cls.properties.add(id);
  if (decorators.includes("staticmethod")) return;
  const params = node.childForFieldName("parameters");
  const first = params ? children(params)[0] : undefined;
  fn.selfName = first ? paramName(first) : undefined;
  const isEnter = node.childForFieldName("name")?.text === "__enter__";
  const body = node.childForFieldName("body");
  const plain = decorators.length === 0 && node.children[0]?.type !== "async";
  if (isEnter && plain && body && fn.selfName && returnsSelf(body, fn.selfName)) cls.entersSelf.add(id);
}

// --- resolution --------------------------------------------------------------------------------

type Member = { id: string; kind: EntityKind };

export type Names = {
  entityOf(scope: PyScope, chain: string[]): Member | undefined;
  member(c: ClassInfo, name: string): Member | undefined;
  basesOf(c: ClassInfo): ClassInfo[];
};

export class TypeResolver {
  private readonly names: Names;
  private readonly classById: ReadonlyMap<string, ClassInfo>;
  private readonly descendants = new Map<string, ClassInfo[]>();
  private readonly properties = new Set<string>();
  private readonly entersSelf = new Set<string>();

  constructor(names: Names, classById: ReadonlyMap<string, ClassInfo>) {
    this.names = names;
    this.classById = classById;
    for (const c of classById.values()) {
      for (const id of c.properties) this.properties.add(id);
      for (const id of c.entersSelf) this.entersSelf.add(id);
      for (const a of this.lineage(c).slice(1)) {
        const list = this.descendants.get(a.id);
        if (list) list.push(c);
        else this.descendants.set(a.id, [c]);
      }
    }
  }

  /** `c` and its resolved ancestors. */
  private lineage(c: ClassInfo): ClassInfo[] {
    const out = new Set([c]);
    for (const k of out) for (const b of this.names.basesOf(k)) out.add(b);
    return [...out];
  }

  /**
   * The method `receiver.name()` calls from `scope`, when the class of the receiver is stated.
   * Properties and attributes that hold a callable are not methods.
   */
  method(scope: PyScope, receiver: Receiver, name: string): Member | undefined {
    const cls = this.classOfReceiver(scope, receiver);
    const found = cls && this.names.member(cls, name);
    if (!cls || found?.kind !== "Method" || this.properties.has(found.id)) return undefined;
    const reassigned = this.lineage(cls).some((k) => k.scope.vars.has(name) || k.attrs.has(name));
    return reassigned ? undefined : found;
  }

  private classOfReceiver(scope: PyScope, receiver: Receiver): ClassInfo | undefined {
    if ("ctor" in receiver) return this.classNamed(scope, receiver.ctor);
    if ("name" in receiver) return this.classOfVar(scope, receiver.name);
    const cls = selfClass(scope, receiver.self);
    return cls && this.classOfAttr(cls, receiver.attr);
  }

  /** The class `chain` names from `scope`; undefined if a variable of that name gets in the way. */
  private classNamed(scope: PyScope, chain: string[]): ClassInfo | undefined {
    for (let s: PyScope | undefined = scope; s; s = s.parent) {
      if (s.kind === "class" && s !== scope) continue;
      if (s.vars.get(chain[0])?.some((v) => v.t !== "none")) return undefined;
      if (s.table.has(chain[0])) break;
    }
    const e = this.names.entityOf(scope, chain);
    return e?.kind === "Class" ? this.classById.get(e.id) : undefined;
  }

  /** A protocol only names a shape: the method that runs is some other class's. */
  private stated(scope: PyScope, chain: string[]): ClassInfo | undefined {
    const cls = this.classNamed(scope, chain);
    return cls?.bases.some((b) => b.at(-1) === "Protocol") ? undefined : cls;
  }

  private classOfVar(scope: PyScope, name: string): ClassInfo | undefined {
    for (let s: PyScope | undefined = scope; s; s = s.parent) {
      if (s.kind === "class" && s !== scope) continue;
      const sources = s.vars.get(name);
      const b = s.table.get(name);
      // A def, class or import of the same name is a second meaning.
      if (sources) return b && b.t !== "unres" ? undefined : (this.unify(sources) ?? undefined);
      if (b) return undefined;
    }
    return undefined;
  }

  /**
   * The class of `self.attr` in `cls`: stated by the class or its ancestors; subclasses can only
   * contradict it (test subclasses do not count for production classes). Writes from outside the
   * class (`obj.attr = ...`) are not collected.
   */
  private classOfAttr(cls: ClassInfo, attr: string): ClassInfo | undefined {
    const own = this.lineage(cls);
    const subclasses = (this.descendants.get(cls.id) ?? []).filter((d) => cls.test || !d.test);
    const all = [...own, ...subclasses];
    if (all.some((k) => k.broken || k.members.has(attr))) return undefined;
    const sources = (classes: ClassInfo[]) =>
      classes.flatMap((k) => [...(k.scope.vars.get(attr) ?? []), ...(k.attrs.get(attr) ?? [])]);
    const stated = this.unify(sources(own));
    return stated && this.unify(sources(all)) === stated ? stated : undefined;
  }

  /** The one class every source gives; null when they only say nothing, undefined on doubt. */
  private unify(sources: Source[]): ClassInfo | null | undefined {
    let out: ClassInfo | null = null;
    for (const source of sources) {
      if (source.t === "none") continue;
      const cls = this.classOfSource(source);
      if (source.t === "hint" && !cls) continue;
      if (!cls || (out && out !== cls)) return undefined;
      out = cls;
    }
    return out;
  }

  private classOfSource(source: Exclude<Source, { t: "none" }>): ClassInfo | undefined {
    switch (source.t) {
      case "unknown":
        return undefined;
      case "var":
        return this.classOfVar(source.at, source.name);
      case "ann":
        return this.stated(source.at, source.chain);
      case "with": {
        const cls = this.classNamed(source.at, source.chain);
        const enter = cls && this.names.member(cls, "__enter__");
        return enter && this.entersSelf.has(enter.id) ? cls : undefined;
      }
      default:
        return this.classNamed(source.at, source.chain);
    }
  }
}
