import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  BaseError,
  NotFoundError,
  QueryError,
  UnsafeQueryError,
  WorktreeError,
  codeOf,
  withCode,
} from "../contracts/errors.ts";
import type { IndexStats } from "../contracts/graph.ts";
import { type Manager, createManager, defaultServerDeps } from "../managers/codegraph-manager.ts";
import { type RootFacts, type Selection, describeRoot, selectRoot, useRoot } from "../managers/roots.ts";
import type { ServerDeps, SyncResult } from "../managers/sync.ts";
import type { Config } from "../utilities/config.ts";
import { type LogFields, errorFields, hashQuery, logEvent } from "../utilities/logger.ts";
import { summarize } from "./index-summary.ts";

export type { ServerDeps };

export const SERVER_NAME = "codegraph-mcp";
export const SERVER_VERSION = "0.4.0";

const WORKTREE_DESCRIPTION =
  "absolute path of a registered git worktree of this repo (default: the configured root). The first line " +
  "`codegraph: {...}` names the root examined; without that line, the worktree was not examined.";

/** The arguments of a tool: `shape` plus `worktree`; any other key is an error. */
const toolArgs = <S extends z.ZodRawShape>(shape: S) =>
  z.strictObject({ ...shape, worktree: z.string().optional().describe(WORKTREE_DESCRIPTION) });

const IndexArgsSchema = toolArgs({});

const ListFileEntitiesArgsSchema = toolArgs({
  path: z.string().describe("relative path of the file"),
});

const ListEntityRelationshipsArgsSchema = toolArgs({
  path: z.string().describe("relative path of the file entity appears in"),
  name: z.string().describe("name of entity"),
});

const TargetSchema = z.strictObject({
  path: z.string().describe("repo-relative file path, e.g. src/server.ts"),
  name: z.string().optional().describe("entity name or qualified name (Class.method); omit to target the whole file"),
});
const DepthSchema = z.number().int().min(1).max(5).optional();

const FindEntityArgsSchema = toolArgs({
  name: z.string().min(1).describe("entity name or qualified name (exact; falls back to substring)"),
});
const ImpactArgsSchema = toolArgs({
  path: TargetSchema.shape.path,
  name: TargetSchema.shape.name,
  depth: DepthSchema.describe("hops to follow backwards (default 3, max 5)"),
});
const DependenciesArgsSchema = toolArgs({
  path: TargetSchema.shape.path,
  name: TargetSchema.shape.name,
  depth: DepthSchema.describe("hops to follow forwards (default 2, max 5)"),
});
const EstimateArgsSchema = toolArgs({
  targets: z.array(TargetSchema).min(1).max(50).describe("entities or files the change will modify"),
  depth: DepthSchema.describe("hops for the blast radius (default 3, max 5)"),
});
const TestsForArgsSchema = toolArgs({ path: TargetSchema.shape.path, name: TargetSchema.shape.name });
const CypherArgsSchema = toolArgs({
  query: z
    .string()
    .min(1)
    .describe("read-only Cypher in the active backend's dialect; $repo is bound to this repository"),
  params: z.record(z.string(), z.unknown()).optional(),
});

const DiffArgsSchema = toolArgs({
  base: z.string().min(1).max(200).optional().describe("base ref (branch, tag or commit); default: the formal branch"),
  maxItems: z.number().int().min(1).max(500).optional().describe("cap per list (default 50, max 500)"),
});

type ToolInput = Tool["inputSchema"];

const toInputSchema = (schema: z.ZodType): ToolInput => z.toJSONSchema(schema, { target: "draft-7" }) as ToolInput;

type ToolCtx = { config: Config; manager: Manager; meta: ToolMeta };
type ParsedCall = { worktree?: string; run: (ctx: ToolCtx) => Promise<ToolResult> };
type ToolDef = {
  name: string;
  description: string;
  inputSchema: ToolInput;
  /** Validates the arguments; the call runs once its root is chosen. */
  parse: (args: unknown) => ParsedCall;
};

function tool<A extends { worktree?: string }>(def: {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  inputSchema?: ToolInput;
  run: (args: A, ctx: ToolCtx) => Promise<ToolResult>;
}): ToolDef {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema ?? toInputSchema(def.schema),
    parse: (args) => {
      const a = parse(def.schema, def.name, args);
      return { worktree: a.worktree, run: (ctx) => def.run(a, ctx) };
    },
  };
}

const TOOL_TABLE: ToolDef[] = [
  tool({
    name: "index",
    description: "Indexes the codebase to create a graph of entities and relationships.",
    schema: IndexArgsSchema,
    inputSchema: {
      type: "object",
      properties: { worktree: { type: "string", description: WORKTREE_DESCRIPTION } },
      required: [],
      additionalProperties: false,
    } as ToolInput,
    run: async (_args, { config, manager }) => {
      const r = await manager.index();
      if (config.store) return text(syncSummary(r));
      const { stdout, stderr } = summarize(r.stats as IndexStats); // a forced sync always re-indexes
      return text(`Indexed.\nstdout: ${stdout}\nstderr: ${stderr}`);
    },
  }),
  tool({
    name: "list_file_entities",
    description:
      "Provides a list of all entities within a specified file. Returns a list of entities, including their names, types (e.g., Function, Class, Import), and locations (start and end lines). Use this to explore the contents of a file.",
    schema: ListFileEntitiesArgsSchema,
    run: async (a, { manager }) => {
      return text(JSON.stringify(await manager.listFileEntities(a.path), null, 2));
    },
  }),
  tool({
    name: "list_entity_relationships",
    description:
      "Lists the relationships (Calls, Inheritance, Implementations) of a specify entity. Returns details about the related entities (source and target) and the type of relationship. Use this to understand how an entity interacts with other parts of the code.",
    schema: ListEntityRelationshipsArgsSchema,
    run: async (a, { manager }) => {
      return text(JSON.stringify(await manager.listEntityRelationships(a.path, a.name), null, 2));
    },
  }),
  tool({
    name: "find_entity",
    description:
      "Code graph: find functions/classes/methods/types by name or qualified name (Class.method) across the repo. Returns file, line range, kind, size (loc), cyclomatic complexity, fan-in/out and whether it is exported. Use instead of grep to locate a symbol.",
    schema: FindEntityArgsSchema,
    run: async (a, { manager }) => {
      return json(await manager.findEntity(a.name));
    },
  }),
  tool({
    name: "impact",
    description:
      "Code graph: blast radius of changing an entity (or a whole file if name is omitted). Follows calls, references, inheritance and implementations backwards plus files importing it, and lists dependents grouped by file, modules touched and the test files that reach it. depth limits the dependents (summary.depthLimited: there are more further out), not the search for tests (testsTotal, testsTruncated). possibleCallers are inferred by method name when the receiver type is unknown and may be wrong; possibleCallers.excluded lists targets whose name is too common or shared to infer, so no callers there proves nothing. Call before editing shared code.",
    schema: ImpactArgsSchema,
    run: async (a, { manager }) => {
      return json(await manager.impact([{ path: a.path, name: a.name }], a.depth ?? 3));
    },
  }),
  tool({
    name: "dependencies",
    description:
      "Code graph: what an entity (or file) depends on — callees, referenced types, base classes (transitively), imported files and external packages. Use to understand context before modifying or moving code.",
    schema: DependenciesArgsSchema,
    run: async (a, { manager }) => {
      return json(await manager.dependencies([{ path: a.path, name: a.name }], a.depth ?? 2));
    },
  }),
  tool({
    name: "estimate_change",
    description:
      "Code graph: estimate the size/risk of a change touching the given targets. Returns raw signals (dependents, files, modules crossed, exported API, complexity, test coverage, git churn, hidden co-change coupling), an uncalibrated S/M/L/XL size with reasons, and the tests to run, searched beyond depth (testsTotal, testsTruncated: the list is incomplete). Call when planning a feature or bugfix.",
    schema: EstimateArgsSchema,
    run: async (a, { manager }) => {
      return json(await manager.estimateChange(a.targets, a.depth ?? 3));
    },
  }),
  tool({
    name: "tests_for",
    description:
      "Code graph: test files that exercise an entity or file (via calls or references at any distance, or a direct import), closest first. Returns { tests, total, truncated }; when truncated, more tests may reach it. Use to pick which tests to run after a change.",
    schema: TestsForArgsSchema,
    run: async (a, { manager }) => {
      return json(await manager.testsFor([{ path: a.path, name: a.name }]));
    },
  }),
  tool({
    name: "cypher_read",
    description:
      "Code graph: run a read-only Cypher query on the embedded LadybugDB graph of this repo (writes, LOAD/COPY/INSTALL, settings and procedures other than show_tables/table_info are rejected; 10 s timeout, 200 rows). $repo is bound to this repo. Nodes: a single :CodeNode table (filter on kind: File/Function/Method/Class/Interface/Type/Enum/Folder) with properties id, repo, kind, name, qname, file, module, startLine, endLine, loc, cc, exported, fanIn, fanOut, isTest, testEntry (runnable test file), commits, churn; :CodeRepo {id, path, head}. Relationships: CONTAINS, CALLS, REFERENCES, EXTENDS, IMPLEMENTS, OVERRIDES, IMPORTS, CO_CHANGES {count}, MAY_CALL {count, line, candidates} (call inferred by method name, unknown receiver type; may be wrong). Python v1 caveats: no type inference (x.m(), self.a.m() are CALLS only when an annotation, constructor or with states the class, else MAY_CALL), no re-exports via __init__, import roots are repo and src/ only. Caveats: fanIn/fanOut count only calls and references (not inheritance), are null on File nodes and fanIn includes test callers; CO_CHANGES needs git history.",
    schema: CypherArgsSchema,
    run: async (a, { manager, meta }) => {
      Object.assign(meta, hashQuery(a.query));
      const rows = await manager.cypherRead(a.query, a.params ?? {});
      Object.assign(meta, { guard: "accepted", rows: rows.length, truncated: rows.length >= CYPHER_MAX_ROWS });
      return json(rows);
    },
  }),
  tool({
    name: "diff_vs_base",
    description:
      "Code graph: compares the working tree (uncommitted work included) with the merge-base of HEAD and the formal branch (base arg, then CODEGRAPH_BASE_BRANCH, then origin/HEAD, then main/master/develop; no fetch; an automatic base sharing no history with HEAD is skipped, see base.skipped). Reports files and entities added/removed, entities changed in place (entities.modified: signature or body), entities in modified files, edges added/removed, side effects (changed edges whose source file did not change), dependents of removed entities and test files to run (changed tests first, then closest first; testsTotal, testsTruncated: the list is incomplete). Changes outside any entity (imports, top-level constants) and comment-only edits show only as a modified file; a moved entity is removed + added. files.outsideGraph counts files with committed changes that the graph does not cover (uncommitted ones are not counted). The first call per base commit builds a second index (~1 s per 100 files). Call before opening a PR.",
    schema: DiffArgsSchema,
    run: async (a, { manager }) => {
      return json(await manager.diffVsBase(a));
    },
  }),
];

/** What ListTools advertises: derived from the table, so listing and dispatch cannot drift apart. */
export const TOOLS = TOOL_TABLE.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

/** What a tool call reveals to the log: counts and a query hash, never the query, its rows or any source. */
type ToolMeta = { rows?: number; truncated?: boolean; guard?: "accepted" | "rejected"; hash?: string; length?: number };

const CYPHER_MAX_ROWS = 200;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (value: string, isError = false): ToolResult =>
  isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] };

function parse<T>(schema: z.ZodType<T>, tool: string, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) throw withCode("invalid-args", new Error(`Invalid arguments for ${tool}: ${parsed.error}`));
  return parsed.data;
}

const json = (value: unknown): ToolResult => text(JSON.stringify(value, null, 1));

function syncSummary(r: SyncResult): string {
  const p = r.projection;
  const rels = p
    ? Object.entries(p.relationships)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")
    : "";
  const neo = p ? `\nGraph store: nodes=${p.nodes} ${rels}` : "";
  return `Indexed (${r.reason ?? r.status}) in ${r.ms}ms: files=${r.files ?? "?"} entities=${r.entities ?? "?"}${neo}`;
}

/** A tool result and, once the arguments and the worktree are valid, the root it examined. */
type Outcome = { result: ToolResult; examined?: { selection: Selection; passed: boolean } };

/** Runs a tool; the result is the answer without its `codegraph:` line. */
export async function callTool(
  config: Config,
  name: string,
  toolArgs: unknown,
  deps: ServerDeps = defaultServerDeps,
): Promise<ToolResult> {
  return (await invoke(config, name, toolArgs, deps)).result;
}

/**
 * What the MCP client receives: one text block, `codegraph: <JSON of the root examined>`, a newline and the
 * answer. Errors raised before a root is chosen have no such line.
 */
async function respond(config: Config, name: string, toolArgs: unknown, deps: ServerDeps): Promise<ToolResult> {
  const { result, examined } = await invoke(config, name, toolArgs, deps);
  if (!examined) return result;
  const facts = await describeRoot(config, examined.selection);
  const unchanged = name === "diff_vs_base" && result.isError !== true && hasNoChanges(result.content[0].text);
  const line = rootLine(facts, examined.passed, unchanged);
  return { ...result, content: [{ type: "text", text: `${line}\n${result.content[0].text}` }] };
}

function hasNoChanges(diff: string): boolean {
  const { files } = JSON.parse(diff) as { files: Record<string, { total: number } | number> };
  return Object.values(files).every((f) => (typeof f === "number" ? f : f.total) === 0);
}

function noticeFor(facts: RootFacts, passed: boolean, unchanged: boolean): string | undefined {
  if (passed || facts.otherWorktrees === 0) return undefined;
  const head = unchanged
    ? "No changes in this root; other branches were not compared."
    : "Only this root was examined.";
  return facts.subfolder
    ? `${head} This server is configured on a subfolder, so \`worktree\` cannot name another.`
    : `${head} Pass \`worktree\` (absolute path) to query another worktree.`;
}

/** One physical line whatever the paths hold: JSON.stringify, plus the two separators it leaves as they are. */
function rootLine(facts: RootFacts, passed: boolean, unchanged: boolean): string {
  const { subfolder: _subfolder, ...fields } = facts;
  const notice = noticeFor(facts, passed, unchanged);
  const json = JSON.stringify({ ...fields, ...(notice ? { notice } : {}) });
  return `codegraph: ${json.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")}`;
}

async function invoke(config: Config, name: string, toolArgs: unknown, deps: ServerDeps): Promise<Outcome> {
  const t0 = Date.now();
  const meta: ToolMeta = {};
  logEvent(deps.logger, "debug", "tool.call", { tool: name });
  const outcome = await runTool(config, name, toolArgs, deps, meta);
  logEvent(deps.logger, "info", "tool.result", {
    tool: name,
    ok: outcome.result.isError !== true,
    ms: Date.now() - t0,
    ...meta,
  });
  return outcome;
}

async function runTool(
  config: Config,
  name: string,
  toolArgs: unknown,
  deps: ServerDeps,
  meta: ToolMeta,
): Promise<Outcome> {
  let examined: Outcome["examined"];
  try {
    const definition = TOOL_TABLE.find((t) => t.name === name);
    if (!definition) return { result: text(`Unknown tool: ${name}`, true) };
    const call = definition.parse(toolArgs);
    const passed = call.worktree !== undefined;
    const selection = await selectRoot(config, call.worktree);
    examined = { selection, passed };
    const { target } = selection;
    const manager = createManager(target, deps);
    const run = () => call.run({ config: target, manager, meta });
    const result = await useRoot(config, selection, passed, deps.logger, run);
    return { result, examined };
  } catch (error) {
    // The message of an error on a worktree may hold its path: the log gets only the class.
    const otherRoot = examined !== undefined && examined.selection.target !== config;
    return { result: failure(name, error, deps, meta, otherRoot), examined };
  }
}

function failure(name: string, error: unknown, deps: ServerDeps, meta: ToolMeta, classOnly: boolean): ToolResult {
  // A cypher_read error can echo the query (guard, parser): log its class and the query hash only.
  // Domain errors (not found, query, base, worktree) carry safe messages for the client. Any other error
  // (store, unknown) may embed paths or data, so only its class is logged.
  const domain =
    error instanceof NotFoundError ||
    error instanceof QueryError ||
    error instanceof BaseError ||
    error instanceof WorktreeError;
  const errorClass = Object(error).constructor.name;
  const code = codeOf(error);
  const detail: LogFields =
    name === "cypher_read"
      ? { errorClass, code, hash: meta.hash }
      : domain && !classOnly && !(error instanceof WorktreeError)
        ? { code, ...errorFields(error) }
        : { errorClass, code };
  if (error instanceof UnsafeQueryError) {
    meta.guard = "rejected";
    logEvent(deps.logger, "warn", "guard.reject", { tool: name, ...detail });
    return text(error.message, true);
  }
  if (domain) {
    logEvent(deps.logger, "warn", "error", { tool: name, ...detail });
    return text(error.message, true);
  }
  logEvent(deps.logger, "error", "error", { tool: name, ...detail });
  const msg = error instanceof Error ? error.message : String(error);
  return text(`Error: ${msg}`, true);
}

export function createServer(config: Config, deps: ServerDeps = defaultServerDeps): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    respond(config, request.params.name, request.params.arguments, deps),
  );
  return server;
}
