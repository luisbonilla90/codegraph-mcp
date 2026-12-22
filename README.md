# codegraph-mcp (hardened)

> Derived from [CartographAI/mcp-server-codegraph](https://github.com/CartographAI/mcp-server-codegraph), originally created by
> Vivek Kalyan / Cartograph, focused on keeping your code private. Independent project, not affiliated with them. MIT
> licensed: see [`LICENSE`](LICENSE).

A [Model Context Protocol](https://github.com/modelcontextprotocol) server that indexes a codebase into a graph and
projects it into an embedded graph database — **LadybugDB** (the maintained fork of Kùzu; no server, no
network) — so an agent (Claude Code) can query blast radius, dependencies, tests and change-size
signals before and during a feature or bugfix.

Start here: [what it is and how it works](https://github.com/luisbonilla90/codegraph-mcp/blob/main/docs/overview.md) · [setup](https://github.com/luisbonilla90/codegraph-mcp/blob/main/docs/setup.md) ·
[using it from Claude Code](https://github.com/luisbonilla90/codegraph-mcp/blob/main/docs/claude-code.md).

## Features

- Builtin indexer (default, any OS): TypeScript compiler API over JS/TS (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`).
  Calls, references, inheritance, implementations, overrides and imports are resolved through the type checker
  (aliases, barrels, namespaces, `this`/`super`, CommonJS, JSX, tsconfig `paths`), so homonyms resolve correctly.
- Python v1 (tree-sitter, `.py`): entities (Function/Class/Method), imports, calls, inheritance and overrides, test flags
  (`test_*.py`, `*_test.py` are test entries; `conftest.py` and helpers under `tests/` are test files, not entries).
  Limits: no type inference (`x.m()` and `self.a.m()` stay unresolved); a parameter called as a function is unresolved;
  re-exports through `__init__.py` are not followed; calls in default arguments and class-base expressions are not
  collected; import roots are the repo and `src/` only (others, e.g. `src/python/`, become external); names from
  `__all__` and star imports are not bound; `.pyi` is skipped; dynamic calls (`getattr`, `eval`) are out.
- Per entity: stable id, range, LOC, cyclomatic complexity, exported flag, fan-in/out. Per file: git churn,
  commits, authors (count only), last change, co-change coupling. No source code is stored anywhere.
- Graph store behind one port (`src/store.ts`), implemented by LadybugDB (`src/ladybug.ts`); domain queries
  never see the dialect and a contract test suite pins the port for any future adapter. Reloaded per repo when the
  working tree changes (stat + HEAD check before each query, lock file across processes). The JSON index stays
  the source of truth.
- Optional external `graph` binary (macOS arm64, `CODEGRAPH_INDEXER=binary`) for Rust, as upstream (Python is covered by the builtin indexer).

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

| Tool              | Inputs                                                                                                                                                                   | Returns                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `find_entity`     | `name`                                                                                                                                                                   | matching entities with file, lines, kind, loc, cc, fan-in/out, exported                                                                              |
| `impact`          | `path`, `name?`, `depth?` (3)                                                                                                                                            | dependents (calls, references, subclasses, override dispatch) grouped by file, modules, importers, tests                                             |
| `dependencies`    | `path`, `name?`, `depth?` (2)                                                                                                                                            | callees/used types transitively, imported files, external packages                                                                                   |
| `estimate_change` | `targets[]`, `depth?` (3)                                                                                                                                                | raw signals + uncalibrated S/M/L/XL size with reasons + tests to run                                                                                 |
| `tests_for`       | `path`, `name?`                                                                                                                                                          | test files reaching the target                                                                                                                       |
| `diff_vs_base`    | `base?` (ref, default: `origin/HEAD`, else the first of main, origin/main, master, origin/master, develop, origin/develop; or `CODEGRAPH_BASE_BRANCH`), `maxItems?` (50) | structural diff of the working tree vs the merge-base: changed files/entities, new side-effect and introduced edges, broken dependents, tests to run |
| `cypher_read`     | `query`, `params?`                                                                                                                                                       | read-only Cypher on LadybugDB (guarded, read-only connection, 10 s, 200 rows); `$repo` is bound                                                      |

## Hardened: what changed

| Upstream                                                            | This project                                                                                                                                                                                                      |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Downloads `graph` binary from GitHub on **every start**, unverified | **No network at runtime.** Binary installed once via `scripts/install-binary.sh`, SHA-256 verified there **and before every run**                                                                                 |
| `exec()` with string interpolation (shell injection via paths)      | `execFile()` with argv array, no shell                                                                                                                                                                            |
| Writes `index.json` **inside your repo**                            | Index stored in `~/.codegraph/indexes/<hash>.json` (dir 0700, file 0600)                                                                                                                                          |
| Binary inherits your full shell env (tokens, keys)                  | Minimal env: `PATH`, `HOME`, `LANG` only                                                                                                                                                                          |
| No isolation                                                        | macOS: binary runs under `sandbox-exec` with **network denied** and writes limited to the index dir                                                                                                               |
| `npx -y` pulls latest from npm                                      | Dependencies pinned exactly and bundled into a single `dist/index.js`; run with plain `node`                                                                                                                      |
| Needs the binary (macOS only)                                       | Builtin in-process indexer (no subprocess, never executes repo code); binary optional                                                                                                                             |
| —                                                                   | LadybugDB: one private (0600) file per repo, built aside and renamed into place; readers open it read-only                                                                                                        |
| —                                                                   | `cypher_read` is tokenized and checked against allow-lists (functions, schema-listing procedures; no `LOAD`/`COPY`/`INSTALL`/`UPDATE`/`ATTACH`/writes, no `\`, `;` or quote tricks) before a read-only connection |

LadybugDB notes: `@ladybugdb/core` ships prebuilt binaries for linux/darwin x64/arm64 and win32 x64; its install
script only copies the matching prebuilt (on other platforms it would build from source — install with
`--ignore-scripts` there and run with `CODEGRAPH_BACKEND=none`). Linux/macOS only (atomic rename over an open
file). Old `.lbug` files of repos you no longer use stay in `$CODEGRAPH_HOME/ladybug`; delete them by hand.

## Install (Linux / any OS, builtin indexer)

Step-by-step guide: [`docs/setup.md`](https://github.com/luisbonilla90/codegraph-mcp/blob/main/docs/setup.md).

### From npm (Node >= 18)

`--allow-scripts` lets LadybugDB's install script put its prebuilt binary in place; npm 12 blocks it otherwise.

```sh
npm install -g --allow-scripts=@ladybugdb/core @luisbonilla90/codegraph-mcp
claude mcp add --scope project codegraph -- codegraph-mcp /path/to/project   # run it inside the project
codegraph-mcp --sync /path/to/project                                        # first index
```

### From source

Building needs Node >= 22.18; the built server runs on >= 18. `scripts/claude-register` is only in the repository,
not in the npm package.

```sh
git clone https://github.com/luisbonilla90/codegraph-mcp.git && cd codegraph-mcp
npm ci && npm run build
scripts/claude-register /path/to/repo   # Claude Code project-scope MCP + first index (embedded store)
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
      "args": [
        "/absolute/path/to/codegraph-mcp/dist/index.js",
        "/path/to/your/repo"
      ]
    }
  }
}
```

### Configuration (env vars)

| Var                          | Default                                                                                                                 | Purpose                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `CODEGRAPH_HOME`             | `~/.codegraph`                                                                                                          | Where binary and indexes live                                     |
| `CODEGRAPH_BINARY`           | `$CODEGRAPH_HOME/bin/graph`                                                                                             | Binary path                                                       |
| `CODEGRAPH_BINARY_SHA256`    | pinned hash of upstream v0.1.0                                                                                          | Only change if you built/verified your own binary                 |
| `CODEGRAPH_SANDBOX`          | `1` on macOS                                                                                                            | Set `0` to disable `sandbox-exec`                                 |
| `CODEGRAPH_INDEX_TIMEOUT_MS` | `600000`                                                                                                                | Kill the indexer after this many ms                               |
| `CODEGRAPH_INDEXER`          | `builtin`                                                                                                               | `builtin` (TS compiler + Python) or `binary` (external `graph`)     |
| `CODEGRAPH_REPO_ID`          | directory basename                                                                                                      | Logical repo id; part of every node id and the store's `repo` key |
| `CODEGRAPH_BACKEND`          | `ladybug`                                                                                                               | `ladybug` or `none` (JSON index only, graph tools disabled)       |
| `CODEGRAPH_LADYBUG_DIR`      | `$CODEGRAPH_HOME/ladybug`                                                                                               | LadybugDB files (one per repo)                                    |
| `CODEGRAPH_LOG_DIR`          | `$CODEGRAPH_HOME/logs`                                                                                                  | Where JSON Lines logs are written                                 |
| `CODEGRAPH_LOG_LEVEL`        | `info`                                                                                                                  | `debug`, `info`, `warn`, `error` or `off`                         |
| `CODEGRAPH_BASE_BRANCH`      | `origin/HEAD`, else the first existing of `main`, `origin/main`, `master`, `origin/master`, `develop`, `origin/develop` | Default base ref for `diff_vs_base`                               |

`--sync <directory>` re-indexes and reloads the graph store, then exits.
`--index-only <directory> [<output.json>]` indexes without starting the server; without an output it
writes to the index path the server reads (`scripts/index-repo` uses this).

### Logs

JSON Lines, one file per UTC day: `$CODEGRAPH_LOG_DIR/codegraph-YYYY-MM-DD.jsonl` (`.N.jsonl` after a 50 MB roll).
Files are 0600 (a log file that is not ours, is hardlinked or has group/other permissions is refused: one warning, logging off);
the directory is created 0700 only when missing (an existing one is left as is). Retention runs once at process start
and deletes files dated more than 14 days before today (so the last 15 calendar days, today included, are kept). Events: `server.start`, `server.stop`,
`tool.call`, `tool.result` (tool, ok, ms; rows/truncated for `cypher_read`), `sync`, `index.build`, `lock.wait`,
`store.open`, `store.reload`, `guard.reject`, `error`. Logs never contain source code, file contents, env values
or query text: `cypher_read` records only the query hash and length (and the error class on failure).

### Base comparison (`diff_vs_base`)

Compares the working tree with the merge-base of `HEAD` and the base ref (`base` argument, `CODEGRAPH_BASE_BRANCH`,
or the first default branch found). The base index is built in-process from git objects (`ls-tree` + `cat-file`):
no checkout, no worktree, no filters, no hooks, no fetch (a missing ref is an error; fetch it yourself). It is
cached per merge-base sha under `$CODEGRAPH_HOME/indexes` (the 3 most recently used are kept), so the first call per
base sha builds a second full TypeScript program; later calls are a cache hit. Builtin indexer only.

Limitations: `head.dirty` is computed by hashing sources against the `HEAD` tree, so autocrlf/eol/LFS can show files as
modified on a clean tree; entities are paired by name and order, so homonyms in one file can produce noise (modified
entities are pending spike 003); `testsToRun` lists whole test files reaching the changed files (impact targets capped at 50, over-reports) plus every added or modified test file;
a subdirectory root whose tsconfig `extends` a file outside it reads that file from the work tree, not the base commit;
`brokenDependents` lists only dependents left behind in files unchanged by the branch (same sha in base and head), so a reference in an edited file is never reported; an entity moved to another file still counts as removed (over-reported when unchanged code references it);
a partial or shallow clone without the base objects makes `diff_vs_base` fail (it never fetches);
in a monorepo, a `node_modules` symlink to a workspace package is read from disk, not from the base commit.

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
npm run test:coverage    # same, enforcing ≥98% lines, ≥97% branches, 100% functions on src/
```

Needs Node ≥ 22.18 (runs the TypeScript sources directly). The server itself still runs on Node ≥ 18.

| File                       | Layer                     | What it pins                                                                                                                                               |
| -------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/config.test.ts`      | unit                      | CLI parsing, env vars, defaults, index file naming (compatible with existing indexes)                                                                      |
| `test/binary.test.ts`      | unit                      | binary verification: missing, not a file, writable, hash mismatch                                                                                          |
| `test/sandbox.test.ts`     | unit                      | sandbox profile text and escaping                                                                                                                          |
| `test/mirror.test.ts`      | integration (fs)          | which files the binary may see: dot dirs, symlinks, cycles, FIFOs, private views                                                                           |
| `test/graph.test.ts`       | unit                      | query results, sort order, not-found errors, order-independence (50 permutations)                                                                          |
| `test/indexer.test.ts`     | integration (fake binary) | index writing, atomicity, cleanup, failures, timeout, concurrency, env and sandbox isolation (real `sandbox-exec`: network and outside writes get `EPERM`) |
| `test/server.test.ts`      | MCP, in-process           | tool list and schemas, exact tool output text, errors, re-indexing, determinism, concurrent calls, reads during re-index                                   |
| `test/cli.test.ts`         | entry point, in-process   | exit codes and messages for every startup path                                                                                                             |
| `test/e2e.test.ts`         | black box                 | `dist/index.js` as a child process over stdio, `--index-only`, `scripts/index-repo`                                                                        |
| `test/real-binary.test.ts` | golden                    | results from the real pinned binary; skipped if it is not installed                                                                                        |
| `test/ts-indexer.test.ts`  | integration (fs)          | builtin indexer: entity kinds, resolution of homonyms/aliases/barrels/this/super/JSX/CommonJS, overrides, determinism, stable ids, no source               |
| `test/walk.test.ts`        | integration (fs, git)     | discovery: .gitignore via git, minified/large/.d.ts skips, symlinks, FIFOs                                                                                 |
| `test/projection.test.ts`  | unit                      | backend-agnostic projection: labels, relationship types, modules, properties, history                                                                      |
| `test/queries.test.ts`     | unit                      | domain queries on an in-memory reader: every estimate_change branch, caps                                                                                  |
| `test/query-guard.test.ts` | unit                      | cypher_read guard: allowed queries and pinned bypass attempts                                                                                              |
| `test/store-contract.ts`   | contract                  | one end-to-end suite (sync, all graph tools, read-only, guard) run against every backend                                                                   |
| `test/git.test.ts`         | unit + integration (git)  | history parsing (churn, authors, co-change), tree listing, blob reads, minimal git env, real repositories, broken logs                                     |
| `test/sync.test.ts`        | integration (fs)          | sync lock: serialization, stale locks, timeouts, freshness, logged sync events                                                                             |
| `test/logger.test.ts`      | unit + integration (fs)   | log levels, JSON Lines format, permissions, size roll, retention, reserved fields                                                                          |
| `test/logging.test.ts`     | MCP, in-process           | events emitted by server, sync and stores with a recording logger; no source, contents or query text                                                       |
| `test/base.test.ts`        | integration (git)         | base ref resolution, defaults, merge-base, `BaseError` codes                                                                                               |
| `test/base-index.test.ts`  | integration (git)         | base index from git objects equals the working-tree index, cache per sha, GC, locking                                                                      |
| `test/diff.test.ts`        | unit                      | graph diff: files, entities, edges, broken dependents, determinism                                                                                         |
| `test/diff-tool.test.ts`   | MCP, in-process           | `diff_vs_base`: output, errors, dirty flag, caps, logging                                                                                                  |
| `test/ladybug.test.ts`     | integration (embedded)    | contract on LadybugDB, typed columns, atomic swap, reopen on change, failed load rollback                                                                  |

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
