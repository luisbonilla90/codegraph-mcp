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
| `CODEGRAPH_INDEX_TIMEOUT_MS` | `600000` | Kill the indexer after this many ms |

`--index-only <directory> [<output.json>]` indexes without starting the server; without an output it
writes to the index path the server reads (`scripts/index-repo` uses this).

### Indexing rules

- Directories whose names start with `.` (`.git`, `.github`, `.claude`, …) are never indexed. Dot files are.
- Symlinks are followed only when their target is inside the repo and not in a dot directory; links
  that point outside, are broken, or form a cycle are skipped.
- The repo path is canonicalized (symlinks resolved), so it maps to one index however it is written.
- Tool results are sorted (by position, then name), so the same repo always gives the same output even
  though the binary emits nodes and links in random order.
- `list_entity_relationships` covers every entity with that name in the file (e.g. two `run` methods).

## Tests

```sh
npm test                 # builds dist/, then runs every test (node:test, no extra dependencies)
npm run test:coverage    # same, enforcing ≥98% lines, ≥97% branches, 100% functions on src/
```

Needs Node ≥ 22.18 (runs the TypeScript sources directly). The server itself still runs on Node ≥ 18.

| File | Layer | What it pins |
|---|---|---|
| `test/config.test.ts` | unit | CLI parsing, env vars, defaults, index file naming (compatible with existing indexes) |
| `test/binary.test.ts` | unit | binary verification: missing, not a file, writable, hash mismatch |
| `test/sandbox.test.ts` | unit | sandbox profile text and escaping |
| `test/mirror.test.ts` | integration (fs) | which files the binary may see: dot dirs, symlinks, cycles, FIFOs, private views |
| `test/graph.test.ts` | unit | query results, sort order, not-found errors, order-independence (50 permutations) |
| `test/indexer.test.ts` | integration (fake binary) | index writing, atomicity, cleanup, failures, timeout, concurrency, env and sandbox isolation (real `sandbox-exec`: network and outside writes get `EPERM`) |
| `test/server.test.ts` | MCP, in-process | tool list and schemas, exact tool output text, errors, re-indexing, determinism, concurrent calls, reads during re-index |
| `test/cli.test.ts` | entry point, in-process | exit codes and messages for every startup path |
| `test/e2e.test.ts` | black box | `dist/index.js` as a child process over stdio, `--index-only`, `scripts/index-repo` |
| `test/real-binary.test.ts` | golden | results from the real pinned binary; skipped if it is not installed |

`test/fixtures/fake-graph.mjs` stands in for the binary: same CLI and output format, plus switchable
failure modes, delays, shuffled output and a probe that records env, cwd, network and write access.

**For refactors** (for example, moving indexing or queries onto worker threads or processes):
`e2e`, `server`, `cli` and `real-binary` only use the public surface (MCP tools, CLI, files on disk), so
they must keep passing unchanged. The unit tests follow the module layout and can be adapted. The
concurrency tests check that parallel `index` calls (same repo and different repos) all succeed, leave
no temporary files, never mix repos, and that queries during a re-index see the old or the new index,
never a partial one.

### What still reaches the LLM

Tool results (entity names, types, file paths, line numbers) are sent to whatever model your MCP client uses. Source code itself is not returned by any tool.

