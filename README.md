# mcp-server-codegraph (hardened fork)

> Fork of [CartographAI/mcp-server-codegraph](https://github.com/CartographAI/mcp-server-codegraph) focused on keeping your code private.

A [Model Context Protocol](https://github.com/modelcontextprotocol) server that indexes a codebase into a graph and
projects it into a graph database — **Neo4j** (server, Docker) or **LadybugDB** (embedded, the maintained fork of
Kùzu; no server) — so an agent (Claude Code) can query blast radius, dependencies, tests and change-size
signals before and during a feature or bugfix. See [`docs/claude-code.md`](docs/claude-code.md) for the workflow.


## Features
- Builtin indexer (default, any OS): TypeScript compiler API over JS/TS (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`).
  Calls, references, inheritance, implementations, overrides and imports are resolved through the type checker
  (aliases, barrels, namespaces, `this`/`super`, CommonJS, JSX, tsconfig `paths`), so homonyms resolve correctly.
- Per entity: stable id, range, LOC, cyclomatic complexity, exported flag, fan-in/out. Per file: git churn,
  commits, authors (count only), last change, co-change coupling. No source code is stored anywhere.
- Graph store behind one port (`src/store.ts`): Neo4j or LadybugDB, chosen with `CODEGRAPH_BACKEND`. The same
  projection and the same domain queries run on both (one contract test suite). Reloaded per repo when the
  working tree changes (stat + HEAD check before each query, lock file across processes). The JSON index stays
  the source of truth.
- Optional external `graph` binary (macOS arm64, `CODEGRAPH_INDEXER=binary`) for Python/Rust, as upstream.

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

Graph tools (need a graph store; each first brings the graph up to date):

| Tool | Inputs | Returns |
|---|---|---|
| `find_entity` | `name` | matching entities with file, lines, kind, loc, cc, fan-in/out, exported |
| `impact` | `path`, `name?`, `depth?` (3) | dependents (calls, references, subclasses, override dispatch) grouped by file, modules, importers, tests |
| `dependencies` | `path`, `name?`, `depth?` (2) | callees/used types transitively, imported files, external packages |
| `estimate_change` | `targets[]`, `depth?` (3) | raw signals + uncalibrated S/M/L/XL size with reasons + tests to run |
| `tests_for` | `path`, `name?` | test files reaching the target |
| `cypher_read` | `query`, `params?` | read-only Cypher (READ transaction, 10 s, 200 rows); `$repo` is bound |

## Hardened fork: what changed

| Upstream | This fork |
|---|---|
| Downloads `graph` binary from GitHub on **every start**, unverified | **No network at runtime.** Binary installed once via `scripts/install-binary.sh`, SHA-256 verified there **and before every run** |
| `exec()` with string interpolation (shell injection via paths) | `execFile()` with argv array, no shell |
| Writes `index.json` **inside your repo** | Index stored in `~/.codegraph/indexes/<hash>.json` (dir 0700, file 0600) |
| Binary inherits your full shell env (tokens, keys) | Minimal env: `PATH`, `HOME`, `LANG` only |
| No isolation | macOS: binary runs under `sandbox-exec` with **network denied** and writes limited to the index dir |
| `npx -y` pulls latest from npm | Dependencies pinned exactly and bundled into a single `dist/index.js`; run with plain `node` |
| Needs the binary (macOS only) | Builtin in-process indexer (no subprocess, never executes repo code); binary optional |
| — | Neo4j only on loopback unless `CODEGRAPH_NEO4J_ALLOW_REMOTE=1`; password kept in `$CODEGRAPH_HOME/neo4j.env` (0600), not in MCP configs |
| — | LadybugDB: one private (0600) file per repo, built aside and renamed into place; readers open it read-only |
| — | `cypher_read` is tokenized and checked against allow-lists (functions, schema-listing procedures; no `LOAD`/`COPY`/`INSTALL`/`UPDATE`/`ATTACH`/writes, no `\`, `;` or quote tricks) before a read-only session; the Neo4j container also refuses `LOAD CSV` from files and from any IP |

LadybugDB notes: `@ladybugdb/core` ships prebuilt binaries for linux/darwin x64/arm64 and win32 x64; its install
script only copies the matching prebuilt (on other platforms it would build from source — install with
`--ignore-scripts` there and stay on Neo4j). Linux/macOS only for this backend (atomic rename over an open file).
Switching backend leaves the previous backend's data in place (old `.lbug` files or Neo4j nodes); delete it by hand.

## Install (Linux / any OS, builtin indexer)

```sh
npm ci && npm run build
# Either the embedded store (no server):
CODEGRAPH_BACKEND=ladybug scripts/claude-register /path/to/repo
# or Neo4j:
cp docker/.env.example docker/.env   # set NEO4J_PASSWORD
docker compose -f docker/compose.yml --env-file docker/.env up -d   # Neo4j 5.26 on 127.0.0.1:7494/7707
umask 077; printf 'NEO4J_URI=bolt://127.0.0.1:7707\n%s\n' "$(grep ^NEO4J_PASSWORD= docker/.env)" > ~/.codegraph/neo4j.env
scripts/claude-register /path/to/repo   # Claude Code project-scope MCP + first index
node dist/index.js --sync /path/to/repo # re-index + reload the store by hand
```

### Optional: external binary (macOS Apple Silicon)

```sh
./scripts/install-binary.sh          # one-time, verifies SHA-256
CODEGRAPH_INDEXER=binary node dist/index.js /path/to/repo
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
| `CODEGRAPH_INDEXER` | `builtin` | `builtin` (TS compiler, JS/TS) or `binary` (external `graph`) |
| `CODEGRAPH_REPO_ID` | directory basename | Logical repo id; part of every node id and the store's `repo` key |
| `CODEGRAPH_BACKEND` | `neo4j` if a password is configured, else none | `neo4j`, `ladybug` or `none` |
| `CODEGRAPH_LADYBUG_DIR` | `$CODEGRAPH_HOME/ladybug` | LadybugDB files (one per repo) |
| `NEO4J_URI` / `NEO4J_USER` / `NEO4J_PASSWORD` / `NEO4J_DATABASE` | `bolt://127.0.0.1:7707` / `neo4j` / — / `neo4j` | Env or `$CODEGRAPH_HOME/neo4j.env`; no password = graph tools disabled |
| `CODEGRAPH_NEO4J_ALLOW_REMOTE` | unset | `1` allows a non-loopback Neo4j host |

`--sync <directory>` re-indexes and reloads the graph store, then exits.
`--index-only <directory> [<output.json>]` indexes without starting the server; without an output it
writes to the index path the server reads (`scripts/index-repo` uses this).

### Indexing rules

Builtin indexer: inside a git work tree the candidate files come from `git ls-files --cached --others
--exclude-standard` (so `.gitignore`d build output is skipped); otherwise the tree is walked. Also skipped:
`node_modules`, `dist`, `build`, `out`, `target`, `coverage`, `vendor`, virtualenvs, `.d.ts`, files over 1 MB
and minified files (a line over 1000 chars). Only files of the repo enter the TypeScript program: imports of
packages are recorded as `external` names, never loaded.

- Directories whose names start with `.` (`.git`, `.github`, `.claude`, …) are never indexed. Dot files are.
- Symlinks are followed only when their target is inside the repo and not in a dot directory; links
  that point outside, are broken, or form a cycle are skipped.
- The repo path is canonicalized (symlinks resolved), so it maps to one index however it is written.
- Tool results are sorted (by position, then name), so the same repo always gives the same output even
  though the binary emits nodes and links in random order.
- `list_entity_relationships` covers every entity with that name in the file (e.g. two `run` methods).

## Tests

```sh
npm test                 # builds dist/, then runs every test (node:test, no extra dependencies);
                         # LadybugDB contract always runs; the Neo4j one when ~/.codegraph/neo4j.env (or NEO4J_PASSWORD) is set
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
| `test/ts-indexer.test.ts` | integration (fs) | builtin indexer: entity kinds, resolution of homonyms/aliases/barrels/this/super/JSX/CommonJS, overrides, determinism, stable ids, no source |
| `test/walk.test.ts` | integration (fs, git) | discovery: .gitignore via git, minified/large/.d.ts skips, symlinks, FIFOs |
| `test/projection.test.ts` | unit | backend-agnostic projection: labels, relationship types, modules, properties, history |
| `test/queries.test.ts` | unit | domain queries on an in-memory reader: every estimate_change branch, caps; cypher_read guard |
| `test/store-contract.ts` | contract | one end-to-end suite (sync, all graph tools, read-only, guard) run against every backend |
| `test/neo4j.test.ts` | unit + integration | driver values, load statements (fake db), git history, lock; contract against a real Neo4j when configured |
| `test/ladybug.test.ts` | integration (embedded) | contract on LadybugDB, typed columns, atomic swap, reopen on change, failed load rollback |

`test/fixtures/fake-graph.mjs` stands in for the binary: same CLI and output format, plus switchable
failure modes, delays, shuffled output and a probe that records env, cwd, network and write access.

**For refactors** (for example, moving indexing or queries onto worker threads or processes):
`e2e`, `server`, `cli` and `real-binary` only use the public surface (MCP tools, CLI, files on disk), so
they must keep passing unchanged. The unit tests follow the module layout and can be adapted. The
concurrency tests check that parallel `index` calls (same repo and different repos) all succeed, leave
no temporary files, never mix repos, and that queries during a re-index see the old or the new index,
never a partial one.

### What still reaches the LLM

Tool results (entity names, types, file paths, line numbers, metrics) are sent to whatever model your MCP client uses. Source code itself is not returned by any tool and is not stored in the index or in the graph store.

