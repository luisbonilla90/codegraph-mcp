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
  `x.m()` and `self.a.m()` are `Call` links when the code states the class of `x` or `self.a`: an annotation (`Gate`,
  `Gate | None`, `Optional[Gate]`, `"Gate"`), a constructor (`Gate()`, also `Gate().m()`), `with Gate() as x` when
  `__enter__` returns `self`, or `self.a = parameter` with an annotated parameter.
  Limits: no type inference (a name with two types, or bound in any other way, stays untyped: its calls only get
  `MayCall` links, by name); return types, generics, protocols and `isinstance` are not read; assignments to an
  attribute from outside its class are not seen; a parameter called as a function is unresolved;
  re-exports through `__init__.py` are not followed; calls in default arguments and class-base expressions are not
  collected; import roots are the repo and `src/` only (others, e.g. `src/python/`, become external); names from
  `__all__` and star imports are not bound; `.pyi` is skipped; dynamic calls (`getattr`, `eval`) are out.
- Per entity: stable id, range, LOC, cyclomatic complexity, exported flag, fan-in/out. Per file: git churn,
  commits, authors (count only), last change, co-change coupling. No source code is stored anywhere.
- History covers 180 days and follows renames ([what it misses](https://github.com/luisbonilla90/codegraph-mcp/blob/main/docs/claude-code.md)).
- Graph store behind one port (`src/contracts/store.ts`), implemented by LadybugDB (`src/access/graph-store/ladybug.ts`); domain queries
  never see the dialect and a contract test suite pins the port for any future adapter. Reloaded per repo when the
  working tree changes (stat + HEAD check before each query, lock file across processes). The JSON index stays
  the source of truth. A load bulk-copies from CSV files (mode 0600, names and paths as in the graph, no source code)
  written next to the database being built and removed with that directory.

## Architecture

`src/` holds only layer folders (IDesign). Each may import its own component and the layers listed:

| Folder       | What it holds                                              | May import                                |
| ------------ | ---------------------------------------------------------- | ----------------------------------------- |
| `clients/`   | entry point, CLI, MCP server                               | managers, utilities, contracts            |
| `managers/`  | use cases: indexing, queries, `diff_vs_base`               | engines, access, utilities, contracts     |
| `engines/`   | indexing, analysis, diff (they never import each other)    | access, utilities, contracts              |
| `access/`    | graph store, index directory, repository (same rule)       | utilities, contracts                      |
| `utilities/` | config, logger, helpers                                    | utilities, contracts                      |
| `contracts/` | shared types, errors, the graph store port                 | contracts                                 |

`test/architecture.test.ts` enforces these rules and lists the layer and component of every source file.

## Tools

Every tool also takes an optional `worktree` (see [Git worktrees](#git-worktrees)); any other unknown argument is an error.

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
| `impact`          | `path`, `name?`, `depth?` (3)                                                                                                                                            | dependents up to `depth` (calls, references, subclasses, override dispatch) by file, modules, importers, tests                                       |
| `dependencies`    | `path`, `name?`, `depth?` (2)                                                                                                                                            | callees/used types transitively, imported files, external packages                                                                                   |
| `estimate_change` | `targets[]`, `depth?` (3)                                                                                                                                                | raw signals + uncalibrated S/M/L/XL size with reasons + tests to run                                                                                 |
| `tests_for`       | `path`, `name?`                                                                                                                                                          | `{ tests, total, truncated }`: test files reaching the target                                                                                        |
| `diff_vs_base`    | `base?` (ref, default: `CODEGRAPH_BASE_BRANCH`, else `origin/HEAD` or the first of main, origin/main, master, origin/master, develop, origin/develop that shares history with `HEAD`), `maxItems?` (50) | structural diff of the working tree vs the merge-base: changed files, entities added, removed or changed in place (signature or body), new side-effect and introduced edges, broken dependents, tests to run, `files.outsideGraph` |
| `cypher_read`     | `query`, `params?`                                                                                                                                                       | read-only Cypher on LadybugDB (guarded, read-only connection, 10 s, 200 rows); `$repo` is bound                                                      |

Without `name`, `estimate_change` measures a file by its entities: `maxCyclomatic` is the highest among them and
`exportedTargets` counts the exported ones. Its score and `hiddenCoupling` use every dependent, importer and test found,
not the capped lists.

Test lists (`tests_for`, `impact.tests`, `estimate_change.testsToRun`, `diff_vs_base.testsToRun`) are searched over
the whole call graph, not only up to `depth`, plus the files that import a target directly. They are ordered by
distance, then path (a direct importer counts as 1; a test that replaces a helper adds its import hops to the helper's
distance; in `diff_vs_base` changed tests come first) and hold up to 200 files, more only for changed tests. The other
tools add `testsTotal` and `testsTruncated` (`tests_for`: `total` and `truncated`). Truncated means over the cap, or a
search cut by the 2000-node limit or a full store page; then the total counts only the tests found.
`impact.summary.truncated` refers only to the dependents within `depth`, and `summary.depthLimited` says that there are
more further out.

`impact.possibleCallers` come from method names. When a call on a value of unknown type uses a standard-library name (or
a Python dunder), or a name that more than 8 methods share, nothing is inferred and those methods are marked;
`possibleCallers.excluded` (`{ total, truncated, items: [{ name, file, reason }] }`, up to 60, absent when empty) lists
the marked targets, including the methods of a target class or file.

Before each query, and each listing from the JSON index, the server checks whether files or `HEAD` changed and
re-indexes only if they did. A successful check is reused for 250 ms, counted from when the files were read, so only
an edit made within that window can be missed; `diff_vs_base` always checks. A failed re-index is reported as an error
and retried by the next call.

## Hardened: what changed

| Upstream                                                                            | This project                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Downloads `graph` binary from GitHub on **every start**, unverified                 | **No network at runtime.** No external binary: the builtin indexer runs in-process                                                                                                                                |
| Node's `child_process.exec()` with string interpolation (shell injection via paths) | No external binary or subprocess for indexing. The only subprocess is read-only `git`, run with an argv array (`execFile`), no shell                                                                              |
| Writes `index.json` **inside your repo**                                            | Index stored in `~/.codegraph/indexes/<hash>.json` (dir 0700, file 0600)                                                                                                                                          |
| Binary inherits your full shell env (tokens, keys)                                  | No external binary; `git` gets a minimal environment                                                                                                                                                              |
| No isolation                                                                        | Never executes repository code                                                                                                                                                                                    |
| `npx -y` pulls latest from npm                                                      | Dependencies pinned exactly and bundled into a single `dist/index.js`; run with plain `node`                                                                                                                      |
| Needs the binary (macOS only)                                                       | Builtin in-process indexer on any OS                                                                                                                                                                              |
| —                                                                                   | LadybugDB: one private (0600) file per repo, built aside and renamed into place; readers open it read-only                                                                                                        |
| —                                                                                   | `cypher_read` is tokenized and checked against allow-lists (functions, schema-listing procedures; no `LOAD`/`COPY`/`INSTALL`/`UPDATE`/`ATTACH`/writes, no `\`, `;` or quote tricks) before a read-only connection |

LadybugDB notes: `@ladybugdb/core` ships prebuilt binaries for linux/darwin x64/arm64 and win32 x64; its install
script only copies the matching prebuilt (on other platforms it would build from source — install with
`--ignore-scripts` there and run with `CODEGRAPH_BACKEND=none`). Linux/macOS only (atomic rename over an open
file). Old `.lbug` files of repos you no longer use stay in `$CODEGRAPH_HOME/ladybug`; delete them by hand.

## Install (Linux / any OS)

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

### Git worktrees

The server indexes the directory it was started on. To examine a branch checked out in another git worktree of the
same repo, pass `worktree`: the absolute path of its root (the main tree or a linked worktree registered by git). A
relative path, a subfolder, a deleted worktree or another repo is an error that lists the valid roots; the server never
falls back to its own root. A worktree removed while a call is examining it gives an error, not a partial answer. A
server configured on a subfolder of a repo cannot examine other worktrees.

What the client receives is one text block whose first line says what was examined, followed by the answer:

```
codegraph: {"root":"/path/to/repo","branch":"main","commit":"<sha>","dirty":false,"otherWorktrees":1,"notice":"..."}
```

- `branch` is null on a detached HEAD. `commit` and `dirty` describe the index consulted: its HEAD, and whether
  indexed source files differed from it when it was built (a change to a file codegraph does not index leaves `dirty`
  false). `diff_vs_base` reports its own `head.dirty`, computed at query time. Both are null outside git.
  They are read right after the query: if another process re-indexes at that moment, they can describe the newer index.
- `otherWorktrees` counts the other worktrees; null when git's list could not be read completely.
- `notice` appears when `worktree` was not passed and there are (or may be) other worktrees.
- Without this line, no worktree was examined: invalid arguments, an invalid `worktree`, or a server too old to know the
  parameter (such a server ignores it and answers about its own root).

A program that parses the answer must skip the first line.

Each worktree other than the configured root has its own index (JSON, state, base cache and graph store) under
`$CODEGRAPH_HOME/worktrees/<repo key>/<worktree key>/`, also when `CODEGRAPH_LADYBUG_DIR` is set. On calls that pass
`worktree`, folders of worktrees no longer registered are removed and at most 20 are kept per repo and repo id (least
recently used first, never one used in the last hour). A process keeps at most 2 worktree stores open besides its own
root's, more only while that many calls are running.

### Configuration (env vars)

| Var                          | Default                                                                                                                 | Purpose                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `CODEGRAPH_HOME`             | `~/.codegraph`                                                                                                          | Where indexes, store, worktree indexes and logs live              |
| `CODEGRAPH_REPO_ID`          | directory basename                                                                                                      | Logical repo id; part of every node id and the store's `repo` key |
| `CODEGRAPH_BACKEND`          | `ladybug`                                                                                                               | `ladybug` or `none` (JSON index only, graph tools disabled)       |
| `CODEGRAPH_LADYBUG_DIR`      | `$CODEGRAPH_HOME/ladybug`                                                                                               | LadybugDB files of the configured root (one per repo)             |
| `CODEGRAPH_LOG_DIR`          | `$CODEGRAPH_HOME/logs`                                                                                                  | Where JSON Lines logs are written                                 |
| `CODEGRAPH_LOG_LEVEL`        | `info`                                                                                                                  | `debug`, `info`, `warn`, `error` or `off`                         |
| `CODEGRAPH_BASE_BRANCH`      | `origin/HEAD`, else the first existing of `main`, `origin/main`, `master`, `origin/master`, `develop`, `origin/develop` | Default base ref for `diff_vs_base`                               |

`--sync <directory>` re-indexes and reloads the graph store, then exits.
`--index-only <directory> [<output.json>]` indexes without starting the server; without an output it
writes to the index path the server reads (`scripts/index-repo` uses this). It does not load the graph store, so the
next query re-indexes; the same happens after a re-index that failed or was killed.

### Logs

JSON Lines, one file per UTC day: `$CODEGRAPH_LOG_DIR/codegraph-YYYY-MM-DD.jsonl` (`.N.jsonl` after a 50 MB roll).
Files are 0600 (a log file that is not ours, is hardlinked or has group/other permissions is refused: one warning, logging off);
the directory is created 0700 only when missing (an existing one is left as is). Retention runs once at process start
and deletes files dated more than 14 days before today (so the last 15 calendar days, today included, are kept). Events: `server.start`, `server.stop`,
`tool.call`, `tool.result` (tool, ok, ms; rows/truncated for `cypher_read`), `sync`, `index.build`, `lock.wait`,
`store.open`, `store.reload`, `guard.reject`, `error`. Logs never contain source code, file contents, env values
or query text: `cypher_read` records only the query hash and length (and the error class and code on failure).

Every `error` and `guard.reject` event of a tool carries a `code` from a fixed list: `file-not-found`, `not-indexed`,
`entity-not-found`, `not-a-repo`, `invalid-ref`, `missing-ref`, `no-merge-base`, `git-failed`, `invalid-worktree`,
`worktree-removed`, `worktree-changed`, `invalid-args`, `no-store`, `index-missing`, `index-malformed`,
`not-a-directory`, and `internal` for anything else. A query that fails in `cypher_read` is `guard` (refused),
`parse` (not prepared: syntax, unknown names), `timeout` or `engine` (failed while running).

### Errors about paths

When a path given to a tool is not in the graph because an indexing rule leaves it out, the answer is
`Not indexed: <path> (<reason>)`: `excluded directory`, `directory`, `declaration file`, `minified`, `too large`,
`language not supported` or `ignored by git`. Only paths inside the root, also after resolving links, are looked at;
any other missing path is `File not found: <path>`. In a worktree passed as `worktree`, a file or folder that
disappears during the call gives `the worktree changed while being examined; retry`.

### Base comparison (`diff_vs_base`)

Compares the working tree with the merge-base of `HEAD` and the base ref (`base` argument, `CODEGRAPH_BASE_BRANCH`,
`origin/HEAD` or a default branch name). A base picked automatically that shares no history with `HEAD` is skipped for
the next candidate: the answer lists the ones left out in `base.skipped` and a note names them and the one used. A ref
given by `base` or `CODEGRAPH_BASE_BRANCH` is never replaced, and in a shallow clone no other is tried. Only git saying
there is no common ancestor skips a candidate: any other `merge-base` failure is an error.

The base index is built in-process from git objects (`ls-tree` + `cat-file`):
no checkout, no worktree, no filters, no hooks, no fetch (a missing ref is an error; fetch it yourself). It is
cached per merge-base sha under `$CODEGRAPH_HOME/indexes` (the 3 most recently used are kept), so the first call per
base sha builds a second full TypeScript program; later calls are a cache hit.

Limitations: `head.dirty` is computed by hashing sources against the `HEAD` tree, so autocrlf/eol/LFS can show files as
modified on a clean tree; an entity counts as modified when the hash of its signature or body tokens differs (layout, comments, semicolons, commas,
quote style and redundant parentheses do not count; the hashes stay in the JSON index and are never returned); a change outside any entity (imports, top-level constants) or to comments shows
only as a modified file; homonyms in one file are paired by those hashes, then by order, so editing several at once can mislabel them; `testsToRun` lists whole test files reaching the changed files (impact targets capped at 50, over-reports) plus every added or modified test file (`testsTruncated` when the targets or the list were capped);
a subdirectory root whose tsconfig `extends` a file outside it reads that file from the work tree, not the base commit;
`brokenDependents` lists only dependents left behind in files unchanged by the branch (same sha in base and head), so a reference in an edited file is never reported; an entity moved to another file is still removed + added (over-reported in `brokenDependents` when unchanged code references it);
a partial or shallow clone without the base objects makes `diff_vs_base` fail (it never fetches);
in a monorepo, a `node_modules` symlink to a workspace package is read from disk, not from the base commit.

`files.outsideGraph` counts the files with changes committed between the merge-base and `HEAD` that neither the base
graph nor the current one holds (docs, config, other languages, skipped sources), comparing both trees with `ls-tree`
without reading them: each added, removed or changed entry (content or mode) counts once, a symlink or a submodule
pointer like any file, a rename as two. Uncommitted changes to such files are not counted. It covers the indexed
directory only, and is left out, with a note, when a tree cannot be listed.

### Indexing rules

Inside a git work tree the candidate files come from `git ls-files --cached --others
--exclude-standard` (so `.gitignore`d build output is skipped); otherwise the tree is walked. Also skipped:
`node_modules`, `dist`, `build`, `out`, `target`, `coverage`, `vendor`, virtualenvs, `.d.ts`, files over 1 MB
and minified files (lines over 1000 chars hold more than half of the first 64 KB). Only files of the repo enter
the TypeScript program: imports of packages are recorded as `external` names, never loaded.

- Directories whose names start with `.` (`.git`, `.github`, `.claude`, …) are never indexed. Dot files are.
- Symlinks are followed only when their target is inside the repo and not in a dot directory; links
  that point outside, are broken, or form a cycle are skipped.
- The repo path is canonicalized (symlinks resolved), so it maps to one index however it is written.
- Tool results are sorted (by position, then name), so the same repo always gives the same output.
- `list_entity_relationships` covers every entity with that name in the file (e.g. two `run` methods).

## Tests

```sh
npm test                 # builds dist/, then runs every test (node:test, no extra dependencies);
npm run test:coverage    # same, enforcing ≥98% lines, ≥97% branches, 100% functions on src/
```

Needs Node ≥ 22.18 (runs the TypeScript sources directly). The server itself still runs on Node ≥ 18.

| File                        | Layer                    | What it pins                                                                                                                                 |
| --------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/architecture.test.ts` | static                   | layer dependencies, external package users, the public tool contract                                                                         |
| `test/errors.test.ts`       | unit                     | domain errors: `instanceof`, `name`, message, `BaseError` code                                                                               |
| `test/cli-args.test.ts`     | unit                     | CLI argument parsing and usage text                                                                                                          |
| `test/config.test.ts`       | unit                     | env vars, defaults, index file naming (compatible with existing indexes)                                                                     |
| `test/graph.test.ts`        | unit                     | query results, sort order, not-found errors, order-independence (50 permutations)                                                            |
| `test/indexer.test.ts`      | integration (fs)         | index writing, atomicity, permissions, failures, concurrency                                                                                 |
| `test/index-files.test.ts`  | integration (fs, git)    | index directory on disk: file names, modes, locks, state, base-index cache and cleanup                                                       |
| `test/server.test.ts`       | MCP, in-process          | tool list and schemas, exact tool output text, errors, re-indexing, determinism, concurrent calls, reads during re-index                     |
| `test/cli.test.ts`          | entry point, in-process  | exit codes and messages for every startup path                                                                                               |
| `test/e2e.test.ts`          | black box                | `dist/index.js` as a child process over stdio, `--index-only`, `scripts/index-repo`                                                          |
| `test/ts-indexer.test.ts`   | integration (fs)         | builtin indexer: entity kinds, resolution of homonyms/aliases/barrels/this/super/JSX/CommonJS, overrides, determinism, stable ids, no source |
| `test/walk.test.ts`         | integration (fs, git)    | discovery: .gitignore via git, minified/large/.d.ts skips, symlinks, FIFOs                                                                   |
| `test/projection.test.ts`   | unit                     | backend-agnostic projection: labels, relationship types, modules, properties, history                                                        |
| `test/queries.test.ts`      | unit                     | domain queries on an in-memory reader: every estimate_change branch, caps                                                                    |
| `test/query-guard.test.ts`  | unit                     | cypher_read guard: allowed queries and pinned bypass attempts                                                                                |
| `test/store-contract.ts`    | contract                 | one end-to-end suite (sync, all graph tools, read-only, guard) run against every backend                                                     |
| `test/git.test.ts`          | unit + integration (git) | history parsing (churn, authors, co-change, renames), tree listing, blob reads, minimal git env, real repositories, broken logs              |
| `test/sync.test.ts`         | integration (fs)         | sync lock: serialization, stale locks, timeouts, freshness, logged sync events                                                               |
| `test/logger.test.ts`       | unit + integration (fs)  | log levels, JSON Lines format, permissions, size roll, retention, reserved fields                                                            |
| `test/logging.test.ts`      | MCP, in-process          | events emitted by server, sync and stores with a recording logger; no source, contents or query text                                         |
| `test/base.test.ts`         | integration (git)        | base ref resolution, defaults, merge-base, `BaseError` codes                                                                                 |
| `test/base-index.test.ts`   | integration (git)        | base index from git objects equals the working-tree index, cache per sha, GC, locking                                                        |
| `test/diff.test.ts`         | unit                     | graph diff: files, entities, edges, broken dependents, determinism                                                                           |
| `test/diff-tool.test.ts`    | MCP, in-process          | `diff_vs_base`: output, errors, dirty flag, caps, logging                                                                                    |
| `test/not-indexed.test.ts`  | integration (git), MCP   | the reasons of `Not indexed` and the paths outside the root that get none                                                                    |
| `test/worktrees.test.ts`    | MCP, in-process (git)    | `worktree`: validation, one index per worktree, cleanup, open-store cap, the `codegraph:` line                                               |
| `test/ladybug.test.ts`      | integration (embedded)   | contract on LadybugDB, typed columns, atomic swap, reopen on change, failed load rollback, values and paths through CSV                     |

**For refactors** (for example, moving indexing or queries onto worker threads or processes):
`e2e`, `server` and `cli` only use the public surface (MCP tools, CLI, files on disk), so
they must keep passing unchanged. The unit tests follow the module layout and can be adapted. The
concurrency tests check that parallel `index` calls (same repo and different repos) all succeed, leave
no temporary files, never mix repos, and that queries during a re-index see the old or the new index,
never a partial one.

### What still reaches the LLM

Tool results (entity names, types, file paths, line numbers, metrics) are sent to whatever model your MCP client uses. Source code itself is not returned by any tool and is not stored in the index or in the graph store.
