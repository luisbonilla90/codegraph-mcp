import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { type Config, indexPathFor } from "./config.ts";
import { NotFoundError, listEntityRelationships, listFileEntities, loadGraph } from "./graph.ts";
import { runIndexer } from "./indexer.ts";

export const SERVER_NAME = "mcp-server-codegraph";
export const SERVER_VERSION = "0.2.0-hardened";

const ListFileEntitiesArgsSchema = z.object({
  path: z.string().describe("relative path of the file"),
});

const ListEntityRelationshipsArgsSchema = z.object({
  path: z.string().describe("relative path of the file entity appears in"),
  name: z.string().describe("name of entity"),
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
];

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (value: string, isError = false): ToolResult =>
  isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] };

export async function callTool(config: Config, name: string, toolArgs: unknown): Promise<ToolResult> {
  try {
    switch (name) {
      case "index": {
        const { stdout, stderr } = await runIndexer(config, indexPathFor(config));
        return text(`Indexed.\nstdout: ${stdout}\nstderr: ${stderr}`);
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
    if (error instanceof NotFoundError) return text(error.message, true);
    const msg = error instanceof Error ? error.message : String(error);
    return text(`Error: ${msg}`, true);
  }
}

export function createServer(config: Config): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(config, request.params.name, request.params.arguments),
  );
  return server;
}
