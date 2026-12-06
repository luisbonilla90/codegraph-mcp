import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { BaseError } from "./base.ts";
import { type Config, indexPathFor } from "./config.ts";
import { diffVsBase } from "./diff-tool.ts";
import { NotFoundError, listEntityRelationships, listFileEntities, loadGraph } from "./graph.ts";
import { runIndexer } from "./indexer.ts";
import { type LogFields, NOOP_LOGGER, errorFields, hashQuery, logEvent } from "./logger.ts";
import { QueryError, cypherRead, dependencies, estimateChange, findEntity, impact, testsFor } from "./queries.ts";
import { UnsafeQueryError } from "./query-guard.ts";
import type { GraphStore } from "./store.ts";
import { openStore } from "./stores.ts";
import { type ServerDeps, type SyncResult, ensureFresh, syncDeps } from "./sync.ts";

export type { ServerDeps };

export const SERVER_NAME = "mcp-server-codegraph";
export const SERVER_VERSION = "0.4.0-hardened";

const ListFileEntitiesArgsSchema = z.object({
  path: z.string().describe("relative path of the file"),
});

const ListEntityRelationshipsArgsSchema = z.object({
  path: z.string().describe("relative path of the file entity appears in"),
  name: z.string().describe("name of entity"),
});

const TargetSchema = z.object({
  path: z.string().describe("repo-relative file path, e.g. src/server.ts"),
  name: z.string().optional().describe("entity name or qualified name (Class.method); omit to target the whole file"),
});
const DepthSchema = z.number().int().min(1).max(5).optional();

const FindEntityArgsSchema = z.object({
  name: z.string().min(1).describe("entity name or qualified name (exact; falls back to substring)"),
});
const ImpactArgsSchema = z.object({
  path: TargetSchema.shape.path,
  name: TargetSchema.shape.name,
  depth: DepthSchema.describe("hops to follow backwards (default 3, max 5)"),
});
const DependenciesArgsSchema = z.object({
  path: TargetSchema.shape.path,
  name: TargetSchema.shape.name,
  depth: DepthSchema.describe("hops to follow forwards (default 2, max 5)"),
});
const EstimateArgsSchema = z.object({
  targets: z.array(TargetSchema).min(1).max(50).describe("entities or files the change will modify"),
  depth: DepthSchema.describe("hops for the blast radius (default 3, max 5)"),
});
const TestsForArgsSchema = z.object({ path: TargetSchema.shape.path, name: TargetSchema.shape.name });
const CypherArgsSchema = z.object({
  query: z
    .string()
    .min(1)
    .describe("read-only Cypher in the active backend's dialect; $repo is bound to this repository"),
  params: z.record(z.unknown()).optional(),
});

const DiffArgsSchema = z.object({
  base: z.string().min(1).max(200).optional().describe("base ref (branch, tag or commit); default: the formal branch"),
  maxItems: z.number().int().min(1).max(500).optional().describe("cap per list (default 50, max 500)"),
});

const ToolInputSchema = ToolSchema.shape.inputSchema;
type ToolInput = z.infer<typeof ToolInputSchema>;

type ToolCtx = { config: Config; deps: ServerDeps; name: string; meta: ToolMeta };
type ToolDef = {
  name: string;
  description: string;
  inputSchema: ToolInput;
  run: (args: unknown, ctx: ToolCtx) => Promise<ToolResult>;
};

const TOOL_TABLE: ToolDef[] = [
  {
    name: "index",
    description: "Indexes the codebase to create a graph of entities and relationships.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } as ToolInput,
    run: async (_args, { config, deps }) => {
      if (config.store) return text(syncSummary(await ensureFresh(config, { force: true }, syncDeps(deps))));
      const { stdout, stderr } = await runIndexer(config, indexPathFor(config));
      return text(`Indexed.\nstdout: ${stdout}\nstderr: ${stderr}`);
    },
  },
  {
    name: "list_file_entities",
    description:
      "Provides a list of all entities within a specified file. Returns a list of entities, including their names, types (e.g., Function, Class, Import), and locations (start and end lines). Use this to explore the contents of a file.",
    inputSchema: zodToJsonSchema(ListFileEntitiesArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(ListFileEntitiesArgsSchema, name, args);
      await ensureFresh(config, {}, syncDeps(deps));
      return text(JSON.stringify(listFileEntities(loadGraph(indexPathFor(config)), a.path), null, 2));
    },
  },
  {
    name: "list_entity_relationships",
    description:
      "Lists the relationships (Calls, Inheritance, Implementations) of a specify entity. Returns details about the related entities (source and target) and the type of relationship. Use this to understand how an entity interacts with other parts of the code.",
    inputSchema: zodToJsonSchema(ListEntityRelationshipsArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(ListEntityRelationshipsArgsSchema, name, args);
      await ensureFresh(config, {}, syncDeps(deps));
      return text(JSON.stringify(listEntityRelationships(loadGraph(indexPathFor(config)), a.path, a.name), null, 2));
    },
  },
  {
    name: "find_entity",
    description:
      "Code graph: find functions/classes/methods/types by name or qualified name (Class.method) across the repo. Returns file, line range, kind, size (loc), cyclomatic complexity, fan-in/out and whether it is exported. Use instead of grep to locate a symbol.",
    inputSchema: zodToJsonSchema(FindEntityArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(FindEntityArgsSchema, name, args);
      return json(await withGraph(config, deps, (g, repo) => findEntity(g, repo, a.name)));
    },
  },
  {
    name: "impact",
    description:
      "Code graph: blast radius of changing an entity (or a whole file if name is omitted). Follows calls, references, inheritance and implementations backwards plus files importing it, and lists dependents grouped by file, modules touched and the test files that reach it. Call before editing shared code.",
    inputSchema: zodToJsonSchema(ImpactArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(ImpactArgsSchema, name, args);
      return json(
        await withGraph(config, deps, (g, repo) => impact(g, repo, [{ path: a.path, name: a.name }], a.depth ?? 3)),
      );
    },
  },
  {
    name: "dependencies",
    description:
      "Code graph: what an entity (or file) depends on — callees, referenced types, base classes (transitively), imported files and external packages. Use to understand context before modifying or moving code.",
    inputSchema: zodToJsonSchema(DependenciesArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(DependenciesArgsSchema, name, args);
      return json(
        await withGraph(config, deps, (g, repo) =>
          dependencies(g, repo, [{ path: a.path, name: a.name }], a.depth ?? 2),
        ),
      );
    },
  },
  {
    name: "estimate_change",
    description:
      "Code graph: estimate the size/risk of a change touching the given targets. Returns raw signals (dependents, files, modules crossed, exported API, complexity, test coverage, git churn, hidden co-change coupling), an uncalibrated S/M/L/XL size with reasons, and the tests to run. Call when planning a feature or bugfix.",
    inputSchema: zodToJsonSchema(EstimateArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(EstimateArgsSchema, name, args);
      return json(await withGraph(config, deps, (g, repo) => estimateChange(g, repo, a.targets, a.depth ?? 3)));
    },
  },
  {
    name: "tests_for",
    description:
      "Code graph: test files that exercise an entity or file (via calls, references or imports). Use to pick which tests to run after a change.",
    inputSchema: zodToJsonSchema(TestsForArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(TestsForArgsSchema, name, args);
      return json(await withGraph(config, deps, (g, repo) => testsFor(g, repo, [{ path: a.path, name: a.name }])));
    },
  },
  {
    name: "cypher_read",
    description:
      "Code graph: run a read-only Cypher query on the embedded LadybugDB graph of this repo (writes, LOAD/COPY/INSTALL, settings and procedures other than show_tables/table_info are rejected; 10 s timeout, 200 rows). $repo is bound to this repo. Nodes: a single :CodeNode table (filter on kind: File/Function/Method/Class/Interface/Type/Enum/Folder) with properties id, repo, kind, name, qname, file, module, startLine, endLine, loc, cc, exported, fanIn, fanOut, isTest, testEntry (runnable test file), commits, churn; :CodeRepo {id, path, head}. Relationships: CONTAINS, CALLS, REFERENCES, EXTENDS, IMPLEMENTS, OVERRIDES, IMPORTS, CO_CHANGES {count}. Python v1 caveats: no type inference (x.m(), self.a.m() unresolved), no re-exports via __init__, import roots are repo and src/ only. Caveats: fanIn/fanOut count only calls and references (not inheritance), are null on File nodes and fanIn includes test callers; CO_CHANGES needs git history.",
    inputSchema: zodToJsonSchema(CypherArgsSchema) as ToolInput,
    run: async (args, { config, deps, name, meta }) => {
      const a = parse(CypherArgsSchema, name, args);
      Object.assign(meta, hashQuery(a.query));
      const rows = await withGraph(config, deps, (g, repo) => cypherRead(g, repo, a.query, a.params ?? {}));
      Object.assign(meta, { guard: "accepted", rows: rows.length, truncated: rows.length >= CYPHER_MAX_ROWS });
      return json(rows);
    },
  },
  {
    name: "diff_vs_base",
    description:
      "Code graph: compares the working tree (uncommitted work included) with the merge-base of HEAD and the formal branch (base arg, then CODEGRAPH_BASE_BRANCH, then origin/HEAD, then main/master/develop; no fetch). Reports files and entities added/removed, entities in modified files, edges added/removed, side effects (changed edges whose source file did not change), dependents of removed entities and test files to run. Entities changed in place ('modified') are not detected yet: only added/removed plus the entities of modified files. The first call per base commit builds a second index (~1 s per 100 files). Call before opening a PR.",
    inputSchema: zodToJsonSchema(DiffArgsSchema) as ToolInput,
    run: async (args, { config, deps, name }) => {
      const a = parse(DiffArgsSchema, name, args);
      return json(await diffVsBase(config, a, deps));
    },
  },
];

/** What ListTools advertises: derived from the table, so listing and dispatch cannot drift apart. */
export const TOOLS = TOOL_TABLE.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
const defaultServerDeps: ServerDeps = { store: openStore, logger: NOOP_LOGGER };

/** What a tool call reveals to the log: counts and a query hash, never the query, its rows or any source. */
type ToolMeta = { rows?: number; truncated?: boolean; guard?: "accepted" | "rejected"; hash?: string; length?: number };

const CYPHER_MAX_ROWS = 200;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (value: string, isError = false): ToolResult =>
  isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] };

function parse<T>(schema: z.ZodType<T>, tool: string, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) throw new Error(`Invalid arguments for ${tool}: ${parsed.error}`);
  return parsed.data;
}

export const NO_STORE_MESSAGE =
  "Graph store disabled (CODEGRAPH_BACKEND=none): unset it or set CODEGRAPH_BACKEND=ladybug to enable the graph tools.";

/** Brings the graph up to date, then runs `fn` against the configured store (reused across calls). */
async function withGraph<T>(
  config: Config,
  deps: ServerDeps,
  fn: (g: GraphStore, repo: string) => Promise<T>,
): Promise<T> {
  if (!config.store) throw new Error(NO_STORE_MESSAGE);
  await ensureFresh(config, {}, syncDeps(deps));
  return fn(await deps.store(config.store), config.repoId);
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

export async function callTool(
  config: Config,
  name: string,
  toolArgs: unknown,
  deps: ServerDeps = defaultServerDeps,
): Promise<ToolResult> {
  const t0 = Date.now();
  const meta: ToolMeta = {};
  logEvent(deps.logger, "debug", "tool.call", { tool: name });
  const result = await runTool(config, name, toolArgs, deps, meta);
  logEvent(deps.logger, "info", "tool.result", {
    tool: name,
    ok: result.isError !== true,
    ms: Date.now() - t0,
    ...meta,
  });
  return result;
}

async function runTool(
  config: Config,
  name: string,
  toolArgs: unknown,
  deps: ServerDeps,
  meta: ToolMeta,
): Promise<ToolResult> {
  try {
    const tool = TOOL_TABLE.find((t) => t.name === name);
    if (!tool) return text(`Unknown tool: ${name}`, true);
    return await tool.run(toolArgs, { config, deps, name, meta });
  } catch (error) {
    // A cypher_read error can echo the query (guard, parser): log its class and the query hash only.
    // Domain errors (not found, query, base) carry safe messages. Any other error (store, unknown) may embed
    // paths or data, so only its class is logged.
    const domain = error instanceof NotFoundError || error instanceof QueryError || error instanceof BaseError;
    const errorClass = Object(error).constructor.name;
    const detail: LogFields =
      name === "cypher_read" ? { errorClass, hash: meta.hash } : domain ? errorFields(error) : { errorClass };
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
}

export function createServer(config: Config, deps: ServerDeps = defaultServerDeps): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(config, request.params.name, request.params.arguments, deps),
  );
  return server;
}
