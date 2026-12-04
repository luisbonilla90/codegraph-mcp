import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { type Config, indexPathFor } from "./config.ts";
import { NotFoundError, listEntityRelationships, listFileEntities, loadGraph } from "./graph.ts";
import { runIndexer } from "./indexer.ts";
import { QueryError, cypherRead, dependencies, estimateChange, findEntity, impact, testsFor } from "./queries.ts";
import { UnsafeQueryError } from "./query-guard.ts";
import type { GraphStore } from "./store.ts";
import { type StoreConfig, openStore } from "./stores.ts";
import { type SyncDeps, type SyncResult, ensureFresh } from "./sync.ts";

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

const ToolInputSchema = ToolSchema.shape.inputSchema;
type ToolInput = z.infer<typeof ToolInputSchema>;

export const TOOLS = [
  {
    name: "index",
    description: "Indexes the codebase to create a graph of entities and relationships.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } as ToolInput,
  },
  {
    name: "list_file_entities",
    description:
      "Provides a list of all entities within a specified file. Returns a list of entities, including their names, types (e.g., Function, Class, Import), and locations (start and end lines). Use this to explore the contents of a file.",
    inputSchema: zodToJsonSchema(ListFileEntitiesArgsSchema) as ToolInput,
  },
  {
    name: "list_entity_relationships",
    description:
      "Lists the relationships (Calls, Inheritance, Implementations) of a specify entity. Returns details about the related entities (source and target) and the type of relationship. Use this to understand how an entity interacts with other parts of the code.",
    inputSchema: zodToJsonSchema(ListEntityRelationshipsArgsSchema) as ToolInput,
  },
  {
    name: "find_entity",
    description:
      "Code graph: find functions/classes/methods/types by name or qualified name (Class.method) across the repo. Returns file, line range, kind, size (loc), cyclomatic complexity, fan-in/out and whether it is exported. Use instead of grep to locate a symbol.",
    inputSchema: zodToJsonSchema(FindEntityArgsSchema) as ToolInput,
  },
  {
    name: "impact",
    description:
      "Code graph: blast radius of changing an entity (or a whole file if name is omitted). Follows calls, references, inheritance and implementations backwards plus files importing it, and lists dependents grouped by file, modules touched and the test files that reach it. Call before editing shared code.",
    inputSchema: zodToJsonSchema(ImpactArgsSchema) as ToolInput,
  },
  {
    name: "dependencies",
    description:
      "Code graph: what an entity (or file) depends on — callees, referenced types, base classes (transitively), imported files and external packages. Use to understand context before modifying or moving code.",
    inputSchema: zodToJsonSchema(DependenciesArgsSchema) as ToolInput,
  },
  {
    name: "estimate_change",
    description:
      "Code graph: estimate the size/risk of a change touching the given targets. Returns raw signals (dependents, files, modules crossed, exported API, complexity, test coverage, git churn, hidden co-change coupling), an uncalibrated S/M/L/XL size with reasons, and the tests to run. Call when planning a feature or bugfix.",
    inputSchema: zodToJsonSchema(EstimateArgsSchema) as ToolInput,
  },
  {
    name: "tests_for",
    description:
      "Code graph: test files that exercise an entity or file (via calls, references or imports). Use to pick which tests to run after a change.",
    inputSchema: zodToJsonSchema(TestsForArgsSchema) as ToolInput,
  },
  {
    name: "cypher_read",
    description:
      "Code graph: run a read-only Cypher query (writes, LOAD/COPY/INSTALL and procedures other than schema listing are rejected; 10 s timeout, 200 rows). Filter by repo with $repo. Neo4j backend: nodes :CodeNode plus a kind label (File/Function/Method/Class/Interface/Type/Enum/Folder) with properties repo, file, name, qname, kind, start, end, loc, cc, exported, fanIn, fanOut, isTest, module, commits, churn. LadybugDB backend: a single :CodeNode table (filter on kind instead of labels; startLine/endLine instead of start/end) and one database per repo. Relationships in both: CONTAINS, CALLS, REFERENCES, EXTENDS, IMPLEMENTS, OVERRIDES, IMPORTS, CO_CHANGES {count}.",

    inputSchema: zodToJsonSchema(CypherArgsSchema) as ToolInput,
  },
];

export type ServerDeps = { store: (c: StoreConfig) => Promise<GraphStore>; sync?: SyncDeps };

const defaultServerDeps: ServerDeps = { store: openStore };

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (value: string, isError = false): ToolResult =>
  isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] };

function parse<T>(schema: z.ZodType<T>, tool: string, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) throw new Error(`Invalid arguments for ${tool}: ${parsed.error}`);
  return parsed.data;
}

export const NO_STORE_MESSAGE =
  "No graph store configured: set CODEGRAPH_BACKEND=ladybug (embedded, no server) or NEO4J_PASSWORD " +
  "(env or $CODEGRAPH_HOME/neo4j.env) for Neo4j.";

/** Brings the graph up to date, then runs `fn` against the configured store (reused across calls). */
async function withGraph<T>(
  config: Config,
  deps: ServerDeps,
  fn: (g: GraphStore, repo: string) => Promise<T>,
): Promise<T> {
  if (!config.store) throw new Error(NO_STORE_MESSAGE);
  await ensureFresh(config, {}, deps.sync);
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
  try {
    switch (name) {
      case "index": {
        if (config.store) return text(syncSummary(await ensureFresh(config, { force: true }, deps.sync)));
        const { stdout, stderr } = await runIndexer(config, indexPathFor(config));
        return text(`Indexed.\nstdout: ${stdout}\nstderr: ${stderr}`);
      }

      case "find_entity": {
        const a = parse(FindEntityArgsSchema, name, toolArgs);
        return json(await withGraph(config, deps, (g, repo) => findEntity(g, repo, a.name)));
      }

      case "impact": {
        const a = parse(ImpactArgsSchema, name, toolArgs);
        return json(
          await withGraph(config, deps, (g, repo) => impact(g, repo, [{ path: a.path, name: a.name }], a.depth ?? 3)),
        );
      }

      case "dependencies": {
        const a = parse(DependenciesArgsSchema, name, toolArgs);
        return json(
          await withGraph(config, deps, (g, repo) =>
            dependencies(g, repo, [{ path: a.path, name: a.name }], a.depth ?? 2),
          ),
        );
      }

      case "estimate_change": {
        const a = parse(EstimateArgsSchema, name, toolArgs);
        return json(await withGraph(config, deps, (g, repo) => estimateChange(g, repo, a.targets, a.depth ?? 3)));
      }

      case "tests_for": {
        const a = parse(TestsForArgsSchema, name, toolArgs);
        return json(await withGraph(config, deps, (g, repo) => testsFor(g, repo, [{ path: a.path, name: a.name }])));
      }

      case "cypher_read": {
        const a = parse(CypherArgsSchema, name, toolArgs);
        return json(await withGraph(config, deps, (g, repo) => cypherRead(g, repo, a.query, a.params ?? {})));
      }

      case "list_file_entities": {
        const parsed = ListFileEntitiesArgsSchema.safeParse(toolArgs);
        if (!parsed.success) throw new Error(`Invalid arguments for list_file_entities: ${parsed.error}`);
        const graph = loadGraph(indexPathFor(config));
        return text(JSON.stringify(listFileEntities(graph, parsed.data.path), null, 2));
      }

      case "list_entity_relationships": {
        const parsed = ListEntityRelationshipsArgsSchema.safeParse(toolArgs);
        if (!parsed.success) throw new Error(`Invalid arguments for list_entity_relationships: ${parsed.error}`);
        const graph = loadGraph(indexPathFor(config));
        return text(JSON.stringify(listEntityRelationships(graph, parsed.data.path, parsed.data.name), null, 2));
      }

      default:
        return text(`Unknown tool: ${name}`, true);
    }
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof QueryError || error instanceof UnsafeQueryError) {
      return text(error.message, true);
    }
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
