# mcp-server-codegraph (hardened fork)

> Fork of [CartographAI/mcp-server-codegraph](https://github.com/CartographAI/mcp-server-codegraph) focused on keeping your code private.

A [Model Context Protocol](https://github.com/modelcontextprotocol) server that provides tools to generate and query a graph representation in your codebase.


## Features
- 📊 Creates a graph representation of your codebase
- 🔍 Identifies entities (functions, classes, imports) and their relationships
- 🔗 Tracks relationships like function calls, inheritance, and implementations
- 🌐 Supports multiple programming languages (Python, JavaScript, Rust)

## Tools

- **index**
    - Indexes the codebase to create a graph of entities and relationships.
- **list_file_entities**
    - Provides a list of all entities within a specified file.
        - `path` (string): relative path of the file
- **list_entity_relationships**
    - List the relationships of a specific entity
    - Inputs
        - `path` (string): relative path of the file
        - `name` (string): name of entity

## Hardened fork: what changed

| Upstream | This fork |
|---|---|
| Downloads `graph` binary from GitHub on **every start**, unverified | **No network at runtime.** Binary installed once via `scripts/install-binary.sh`, SHA-256 verified there **and before every run** |
| `exec()` with string interpolation (shell injection via paths) | `execFile()` with argv array, no shell |
| Writes `index.json` **inside your repo** | Index stored in `~/.codegraph/indexes/<hash>.json` (dir 0700, file 0600) |
| Binary inherits your full shell env (tokens, keys) | Minimal env: `PATH`, `HOME`, `LANG` only |
| No isolation | macOS: binary runs under `sandbox-exec` with **network denied** and writes limited to the index dir |
| `npx -y` pulls latest from npm | Dependencies pinned exactly and bundled into a single `dist/index.js`; run with plain `node` |

## Install (macOS Apple Silicon)

```sh
./scripts/install-binary.sh          # one-time, verifies SHA-256
npm ci && npm run build              # or use the prebuilt dist/index.js
```

### Claude Desktop

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "node",
      "args": ["/absolute/path/to/codegraph-hardened/dist/index.js", "/path/to/your/repo"]
    }
  }
}
```

### Configuration (env vars)

| Var | Default | Purpose |
|---|---|---|
| `CODEGRAPH_HOME` | `~/.codegraph` | Where binary and indexes live |
| `CODEGRAPH_BINARY` | `$CODEGRAPH_HOME/bin/graph` | Binary path |
| `CODEGRAPH_BINARY_SHA256` | pinned hash of upstream v0.1.0 | Only change if you built/verified your own binary |
| `CODEGRAPH_SANDBOX` | `1` on macOS | Set `0` to disable `sandbox-exec` |

### What still reaches the LLM

Tool results (entity names, types, file paths, line numbers) are sent to whatever model your MCP client uses. Source code itself is not returned by any tool.

