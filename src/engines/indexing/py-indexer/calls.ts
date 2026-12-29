import type { Node } from "web-tree-sitter";
import type { EntityKind } from "../../../contracts/graph.ts";
import { type GraphBuilder, MayCallCandidates, isTestPath } from "../index-common.ts";
import { STANDARD_NAMES } from "./standard-names.ts";
import { type Receiver, type Source, TypeResolver, chainOf, receiverOf } from "./types.ts";

// Python call and heritage facts. Collected per file while the tree is alive (raw: names and
// receiver chains, never source text), resolved across files once every file is discovered.
// A name resolves through scopes, imports and class bases; a receiver also through the types the code
// states (types.ts). There is no inference. An `x.name()` that does not resolve is linked to the repo methods called `name` as MayCall.

export type Binding =
  | { t: "ent"; id: string; kind: EntityKind }
  | { t: "mod"; file: string }
  | { t: "from"; file: string; name: string }
  | { t: "ext" }
  | { t: "unres" };

export type ClassInfo = {
  id: string;
  defScope: PyScope;
  /** Dotted base expressions in source order (`A`, `pkg.B`); keywords are not bases. */
  bases: string[][];
  members: Map<string, { id: string; kind: EntityKind }>;
  methods: { name: string; id: string }[];
  /** The class body; its `vars` are the class-level attributes. */
  scope: PyScope;
  /** Sources of `self.x` / `cls.x`, from every method. */
  attrs: Map<string, Source[]>;
  properties: Set<string>;
  /** `__enter__` defs that return `self`. */
  entersSelf: Set<string>;
  test: boolean;
  /** The file has syntax errors, so bindings may be missing. */
  broken: boolean;
};

export type PyScope = {
  kind: "module" | "class" | "function";
  id: string;
  qname: string;
  parent?: PyScope;
  table: Map<string, Binding>;
  /** What each variable and parameter is bound to. */
  vars: Map<string, Source[]>;
  cls?: ClassInfo;
  /** Name of the first parameter of a method that is not static. */
  selfName?: string;
};

export type CallFact = {
  scope: PyScope;
  line: number;
  chain?: string[];
  viaSuper: boolean;
  /** Called attribute (`m` in `<any expression>.m()`), and the name its receiver starts with, if any. */
  attr?: string;
  root?: string;
  /** The receiver, when it is one a type can be stated for. */
  receiver?: Receiver;
};
export type FileFacts = { rel: string; broken: boolean; module: PyScope; classes: ClassInfo[]; calls: CallFact[] };

/** `a` in `a.b().c[0]`; undefined when the expression does not start with a name. */
function rootOf(n: Node | null): string | undefined {
  if (!n) return undefined;
  if (n.type === "identifier") return n.text;
  if (n.type === "attribute") return rootOf(n.childForFieldName("object"));
  if (n.type === "call") return rootOf(n.childForFieldName("function"));
  if (n.type === "subscript") return rootOf(n.childForFieldName("value"));
  return n.type === "parenthesized_expression" ? rootOf(n.namedChildren[0]) : undefined;
}

/** What a `call` node needs to be resolved later. */
export function callFact(call: Node, scope: PyScope): CallFact {
  const fn = call.childForFieldName("function");
  const line = call.startPosition.row;
  const obj = fn?.type === "attribute" ? fn.childForFieldName("object") : null;
  const isSuper = obj?.type === "call" && obj.childForFieldName("function")?.text === "super";
  if (isSuper) return { scope, line, chain: [fn?.childForFieldName("attribute")?.text ?? ""], viaSuper: true };
  const attr = obj ? fn?.childForFieldName("attribute")?.text : undefined;
  return { scope, line, chain: chainOf(fn), viaSuper: false, attr, root: rootOf(obj), receiver: receiverOf(obj) };
}

/** Names of the parameters of a def; they shadow module names but resolve to nothing. */
export function paramNames(params: Node | null): string[] {
  const out: string[] = [];
  for (const p of params?.namedChildren ?? []) {
    if (!p) continue;
    if (p.type === "identifier") out.push(p.text);
    else if (p.type === "default_parameter" || p.type === "typed_default_parameter") {
      const n = p.childForFieldName("name")?.text;
      if (n) out.push(n);
    } else {
      const n = p.namedChildren.find((c) => c?.type === "identifier")?.text;
      if (n) out.push(n);
    }
  }
  return out;
}

type Facts = Map<string, FileFacts>;

class Resolver {
  private readonly byRel: Facts;
  readonly classById = new Map<string, ClassInfo>();
  private readonly basesCache = new Map<string, ClassInfo[]>();

  constructor(all: FileFacts[]) {
    this.byRel = new Map(all.map((f) => [f.rel, f]));
    for (const f of all) for (const c of f.classes) this.classById.set(c.id, c);
  }

  /** Innermost scope binding of `name`; class scopes are not visible from nested functions. */
  lookup(scope: PyScope, name: string): Binding | undefined {
    for (let s: PyScope | undefined = scope; s; s = s.parent) {
      if (s.kind === "class" && s !== scope) continue;
      const b = s.table.get(name);
      if (b) return b;
    }
    return undefined;
  }

  /** A top-level entity of file `rel`. */
  private inFile(rel: string, name: string): { id: string; kind: EntityKind } | undefined {
    const b = this.byRel.get(rel)?.module.table.get(name);
    return b?.t === "ent" ? b : undefined;
  }

  /** The entity a (possibly dotted) name denotes from `scope`: bare, `from` import or `mod.name`. */
  entityOf(scope: PyScope, chain: string[]): { id: string; kind: EntityKind } | undefined {
    const name = chain[chain.length - 1];
    if (chain.length === 1) {
      const b = this.lookup(scope, name);
      if (b?.t === "ent") return b;
      return b?.t === "from" ? this.inFile(b.file, b.name) : undefined;
    }
    const b = this.moduleOf(scope, chain.slice(0, -1));
    return b?.t === "mod" ? this.inFile(b.file, name) : undefined;
  }

  /** Binding of a receiver chain; the longest dotted key wins and must cover the whole chain. */
  moduleOf(scope: PyScope, recv: string[]): Binding | undefined {
    for (let i = recv.length; i >= 1; i--) {
      const b = this.lookup(scope, recv.slice(0, i).join("."));
      if (b) return i === recv.length || b.t === "ext" ? b : undefined;
    }
    return undefined;
  }

  basesOf(c: ClassInfo): ClassInfo[] {
    const hit = this.basesCache.get(c.id);
    if (hit) return hit;
    const out: ClassInfo[] = [];
    this.basesCache.set(c.id, out); // cycles resolve to what is known so far
    for (const chain of c.bases) {
      const e = this.entityOf(c.defScope, chain);
      const base = e?.kind === "Class" ? this.classById.get(e.id) : undefined;
      if (base && base !== c) out.push(base);
    }
    return out;
  }

  /** `name` in `c`, then in its resolved bases depth-first, left to right. */
  member(c: ClassInfo, name: string, seen = new Set<string>()): { id: string; kind: EntityKind } | undefined {
    if (seen.has(c.id)) return undefined;
    seen.add(c.id);
    return c.members.get(name) ?? this.fromBases(c, name, seen);
  }

  fromBases(c: ClassInfo, name: string, seen = new Set<string>([c.id])) {
    for (const b of this.basesOf(c)) {
      const m = this.member(b, name, seen);
      if (m) return m;
    }
    return undefined;
  }
}

function enclosingClass(scope: PyScope): ClassInfo | undefined {
  for (let s: PyScope | undefined = scope; s; s = s.parent) if (s.cls) return s.cls;
  return undefined;
}

const DUNDER = /^__.*__$/;

/** Repo methods outside test files, by name. */
function methodCandidates(all: FileFacts[]): MayCallCandidates {
  const out = new MayCallCandidates(STANDARD_NAMES, DUNDER);
  for (const f of all.filter((f) => !isTestPath(f.rel))) {
    for (const c of f.classes) for (const m of c.methods) out.add(m.name, m.id);
  }
  return out;
}

/**
 * The method name an unresolved call may be linked by: none for `super().m()`, plain names,
 * a function missing from an indexed module (`mod.f()`) or a receiver that comes from a library.
 */
function inferredName(r: Resolver, { scope, chain, viaSuper, attr, root }: CallFact): string | undefined {
  if (viaSuper || !attr) return undefined;
  if (chain && r.moduleOf(scope, chain.slice(0, -1))?.t === "mod") return undefined;
  return root && r.lookup(scope, root)?.t === "ext" ? undefined : attr;
}

/** Emits Inheritance, Override, Call and MayCall links and the call counters. */
export function resolveFacts(builder: GraphBuilder, all: FileFacts[]): void {
  const r = new Resolver(all);
  for (const f of all) {
    for (const c of f.classes) {
      for (const base of r.basesOf(c)) builder.addLink("Inheritance", c.id, base.id);
      for (const m of c.methods) {
        const target = r.fromBases(c, m.name);
        if (target?.kind === "Method") builder.addLink("Override", m.id, target.id);
      }
    }
  }
  const types = new TypeResolver(r, r.classById);
  const methods = methodCandidates(all);
  for (const f of all) {
    for (const call of f.calls) {
      let outcome = resolveCall(r, call);
      // Types only add links: what already resolves is left as it is.
      if (outcome === "unresolved" && !f.broken && call.receiver && call.attr) {
        outcome = types.method(call.scope, call.receiver, call.attr) ?? outcome;
      }
      if (outcome === "external") builder.stats.externalCalls++;
      else if (outcome === "unresolved") {
        builder.stats.unresolvedCalls++;
        const name = inferredName(r, call);
        if (name) methods.link(builder, call.scope.id, name, call.line);
      } else
        builder.addLink("Call", call.scope.id, outcome.id, {
          line: call.line,
          ...(outcome.kind === "Class" ? { new: true } : {}),
        });
    }
  }
}

type Outcome = { id: string; kind: EntityKind } | "external" | "unresolved";

function resolveCall(r: Resolver, call: CallFact): Outcome {
  const { scope, chain } = call;
  if (!chain) return "unresolved";
  const name = chain[chain.length - 1];
  if (call.viaSuper) {
    const cls = enclosingClass(scope);
    return (cls && r.fromBases(cls, name)) || "unresolved";
  }
  if (chain.length === 1) {
    const b = r.lookup(scope, name);
    if (!b) return "external"; // builtin or an unbound name
    if (b.t === "ext") return "external";
    return r.entityOf(scope, chain) ?? "unresolved";
  }
  const recv = chain.slice(0, -1);
  if (recv.length === 1 && (recv[0] === "self" || recv[0] === "cls")) {
    const cls = enclosingClass(scope);
    return (cls && r.member(cls, name)) || "unresolved";
  }
  const b = r.moduleOf(scope, recv);
  if (b?.t === "ext") return "external";
  return r.entityOf(scope, chain) ?? "unresolved";
}
