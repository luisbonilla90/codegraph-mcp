#!/usr/bin/env node
/**
 * mcp-server-codegraph (hardened fork)
 *
 * Privacy / security changes vs. upstream:
 *  - NO network access at runtime: the `graph` binary is never downloaded by the server.
 *    It must be installed once (scripts/install-binary.sh) and is verified by SHA-256
 *    before every execution. Mismatch => refuse to run.
 *  - The binary is executed with execFile (no shell) => no command injection via paths.
 *  - On macOS the binary runs inside sandbox-exec with network denied and file writes
 *    restricted to the index directory (disable with CODEGRAPH_SANDBOX=0).
 *  - The index is stored OUTSIDE the repository (~/.codegraph/indexes, mode 0600),
 *    so it can never be committed by accident.
 *  - Minimal environment passed to the binary (no tokens/secrets from your shell env).
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import { join, normalize, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

// SHA-256 of https://github.com/CartographAI/graph/releases/download/v0.1.0/graph
// (Mach-O arm64), verified 2026-11-17. Override only if you build/verify your own binary.
const PINNED_BINARY_SHA256 = "bb6048a639c39a8f83cf8be5b5744289229843e7d39b7bffa04f4501ab9f1c8d";

function expandHome(filepath: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return join(os.homedir(), filepath.slice(1));
  }
  return filepath;
}

// ---------- configuration ----------
const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error("Usage: mcp-server-codegraph <directory>");
  process.exit(1);
}

const directory = normalize(resolve(expandHome(args[0])));
const CODEGRAPH_HOME = normalize(resolve(expandHome(process.env.CODEGRAPH_HOME ?? "~/.codegraph")));
const BINARY_PATH = normalize(resolve(expandHome(process.env.CODEGRAPH_BINARY ?? join(CODEGRAPH_HOME, "bin", "graph"))));
const EXPECTED_SHA256 = (process.env.CODEGRAPH_BINARY_SHA256 ?? PINNED_BINARY_SHA256).toLowerCase();
const INDEX_DIR = join(CODEGRAPH_HOME, "indexes");
const USE_SANDBOX = process.platform === "darwin" && process.env.CODEGRAPH_SANDBOX !== "0";
const INDEX_TIMEOUT_MS = 10 * 60 * 1000;

// One index file per repo, named by hash of the absolute path (doesn't leak the path in the filename).
const indexPath = join(INDEX_DIR, `${createHash("sha256").update(directory).digest("hex").slice(0, 32)}.json`);

// ---------- binary verification ----------
function verifyBinary(): void {
  if (!existsSync(BINARY_PATH)) {
    throw new Error(
      `graph binary not found at ${BINARY_PATH}. Install it once with scripts/install-binary.sh (no runtime downloads).`,
    );
  }
  const st = statSync(BINARY_PATH);
  if (!st.isFile()) throw new Error(`${BINARY_PATH} is not a regular file`);
  if (st.mode & 0o022) {
    throw new Error(`${BINARY_PATH} is group/world-writable; refusing to run (chmod 755 it).`);
  }
  const actual = createHash("sha256").update(readFileSync(BINARY_PATH)).digest("hex");
  if (actual !== EXPECTED_SHA256) {
    throw new Error(`graph binary SHA-256 mismatch. expected ${EXPECTED_SHA256}, got ${actual}. Refusing to run.`);
  }
}

function sbplString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function sandboxProfile(): string {
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* (subpath ${sbplString(INDEX_DIR)}) (literal "/dev/null"))`,
  ].join("\n");
}

function runIndexer(outFile: string): Promise<{ stdout: string; stderr: string }> {
  verifyBinary();
  const file = USE_SANDBOX ? "/usr/bin/sandbox-exec" : BINARY_PATH;
  const argv = USE_SANDBOX ? ["-p", sandboxProfile(), BINARY_PATH, directory, outFile] : [directory, outFile];
  return new Promise((res, rej) => {
    execFile(
      file,
      argv,
      {
        cwd: INDEX_DIR,
        env: { PATH: "/usr/bin:/bin", HOME: CODEGRAPH_HOME, LANG: "C" },
        timeout: INDEX_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) rej(new Error(`indexer failed: ${error.message}\nstderr: ${String(stderr).slice(0, 4000)}`));
        else res({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

// ---------- graph loading ----------
// biome-ignore lint/suspicious/noExplicitAny: graph format is defined by the external binary
type Graph = { nodes: any[]; links: any[] };

function loadGraph(): Graph {
  if (!existsSync(indexPath)) {
    throw new Error("Index not found. Run the `index` tool first.");
  }
  const graph = JSON.parse(readFileSync(indexPath, "utf-8"));
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.links)) {
    throw new Error("Index file is malformed. Re-run the `index` tool.");
  }
  return graph;
}

// ---------- MCP server ----------
const server = new Server({ name: "mcp-server-codegraph", version: "0.2.0-hardened" }, { capabilities: { tools: {} } });

const ListFileEntitiesArgsSchema = z.object({
  path: z.string().describe("relative path of the file"),
});

const ListEntityRelationshipsArgsSchema = z.object({
  path: z.string().describe("relative path of the file entity appears in"),
  name: z.string().describe("name of entity"),
});

const ToolInputSchema = ToolSchema.shape.inputSchema;
type ToolInput = z.infer<typeof ToolInputSchema>;

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "index",
      description: "Indexes the codebase to create a graph of entities and relationships.",
      inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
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
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const { name, arguments: toolArgs } = request.params;

    switch (name) {
      case "index": {
        mkdirSync(INDEX_DIR, { recursive: true, mode: 0o700 });
        const tmp = `${indexPath}.${process.pid}.tmp`;
        try {
          const { stdout, stderr } = await runIndexer(tmp);
          chmodSync(tmp, 0o600);
          renameSync(tmp, indexPath);
          return { content: [{ type: "text", text: `Indexed.\nstdout: ${stdout}\nstderr: ${stderr}` }] };
        } finally {
          if (existsSync(tmp)) unlinkSync(tmp);
        }
      }

      case "list_file_entities": {
        const parsed = ListFileEntitiesArgsSchema.safeParse(toolArgs);
        if (!parsed.success) throw new Error(`Invalid arguments for list_file_entities: ${parsed.error}`);
        const filename = parsed.data.path;
        const graph = loadGraph();
        const byId = new Map(graph.nodes.map((n) => [n.id, n]));

        const fileNode = graph.nodes.find((n) => n.type === "File" && n.name === filename);
        if (!fileNode) {
          return { content: [{ type: "text", text: `File not found: ${filename}` }], isError: true };
        }

        const entities = (fileNode.data?.children ?? [])
          .map((id: string) => byId.get(id))
          .filter((n: { name?: string } | undefined) => n?.name)
          // biome-ignore lint/suspicious/noExplicitAny: external format
          .map((n: any) => ({ name: n.name, type: n.type, start: n.data?.start, end: n.data?.end }));

        return { content: [{ type: "text", text: JSON.stringify(entities, null, 2) }] };
      }

      case "list_entity_relationships": {
        const parsed = ListEntityRelationshipsArgsSchema.safeParse(toolArgs);
        if (!parsed.success) throw new Error(`Invalid arguments for list_entity_relationships: ${parsed.error}`);
        const { path: filename, name: entityName } = parsed.data;
        const graph = loadGraph();
        const byId = new Map(graph.nodes.map((n) => [n.id, n]));

        const fileNode = graph.nodes.find((n) => n.type === "File" && n.name === filename);
        if (!fileNode) {
          return { content: [{ type: "text", text: `File not found: ${filename}` }], isError: true };
        }
        const entityNode = graph.nodes.find((n) => n.name === entityName && n.file_id === fileNode.id);
        if (!entityNode) {
          return { content: [{ type: "text", text: `Entity not found: ${entityName} in ${filename}` }], isError: true };
        }

        const relationships = graph.links
          .filter((l) => l.source_id === entityNode.id || l.target_id === entityNode.id)
          .map((l) => {
            const s = byId.get(l.source_id);
            const t = byId.get(l.target_id);
            if (!s || !t) return null;
            return {
              type: l.type,
              source: { name: s.name, type: s.type, start: s.data?.start, end: s.data?.end, file: byId.get(s.file_id)?.name },
              target: { name: t.name, type: t.type, start: t.data?.start, end: t.data?.end, file: byId.get(t.file_id)?.name },
              data: l.data,
            };
          })
          .filter((r) => r !== null);

        return { content: [{ type: "text", text: JSON.stringify(relationships, null, 2) }] };
      }

      default:
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
});

async function runServer() {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`Not a directory: ${directory}`);
  }
  verifyBinary(); // fail fast; no download, no network
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`MCP Server CodeGraph (hardened) on stdio. sandbox=${USE_SANDBOX ? "on" : "off"}`);
}

runServer().catch((error) => {
  console.error("Fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
