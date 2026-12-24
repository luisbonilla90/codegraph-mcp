# codegraph-mcp

MCP server that indexes JS/TS repos (TypeScript compiler API) and Python (tree-sitter, v1) into a JSON graph and a graph-store projection
(embedded LadybugDB, the maintained Kùzu fork; `CODEGRAPH_BACKEND=none` disables it)
for Claude Code. Read `README.md` (architecture, env vars) and `docs/claude-code.md` (workflow, Cypher).

## Commands

```sh
source ~/.nvm/nvm.sh && nvm use 22.23.5   # tests need Node >= 22.18 (type stripping); dist runs on >= 18
npm test                 # build + all tests (store contract runs on embedded LadybugDB, no server)
npm run test:coverage    # gate: lines 98 / branches 97 / functions 100 on src/
npm run typecheck
npx -y @biomejs/biome@1.9.4 check src test    # lint/format (pre-commit uses the same version)
node dist/index.js --sync <repo>               # re-index + reload the graph store
```

## Layout

`src/` holds only layer folders (IDesign):

- `clients/`: index (entry point) · cli · cli-args (usage text and argument parsing) · server (MCP tools) · index-summary (text of the `index` tool)
- `managers/`: codegraph-manager (use cases: startup check, indexing, shutdown, and queries: freshness, then the engine) · sync (freshness, when to re-index and reload) · indexer (build and write the work-tree index: the one path for sync and `--index-only`; directory check) · base-index (cached index of the base commit) · diff-tool (`diff_vs_base`)
- `engines/indexing/`: ts-indexer (builtin indexer) · ts-indexer/commit-fs (TypeScript file-system view of a commit) · py-indexer · ts-indexer/fingerprint and py-indexer/fingerprint (entity signature/body hashes) · index-common
- `engines/analysis/`: queries (domain logic over the port, no Cypher) · graph (pure queries over the JSON index); `engines/diff` (graph diff)
- `access/graph-store/`: ladybug (store adapter) · stores (backend selection) · projection (backend-agnostic nodes/rels) · query-guard
- `access/repository/`: walk (file discovery) · git (history) · base (base ref, merge-base) · repository-access (a commit's files and bytes from git objects, work-tree dirtiness)
- `access/index-access`: the index directory (repo hash and index path, names, modes, locks, state, reads/writes, index loading, base-index cache and its cleanup)
- `utilities/`: config (env, paths, store selection) · logger (JSON Lines logs) · compare · fsutil
- `contracts/`: shared types, errors and the GraphReader/GraphWriter store port; imports nothing

## Rules

- Never store or return source code (no `content` in index, graph store or tool output).
- Domain code never writes Cypher: add a GraphReader method and implement it in the adapter; the shared
  contract (`test/store-contract.ts`) must pass on every adapter.
- No network; never execute repo code (no `require` of repo configs).
- Graph queries stay read-only; the projection is written only through `GraphWriter.replaceRepo`.
- `cypher_read` goes through `assertSafeReadQuery` (src/access/graph-store/query-guard.ts) inside each adapter's `rawQuery`;
  extend its allow-lists, never loosen the tokenizer rules (no `\`, no `;`, no adjacent quoted tokens).
- Logs never contain source, file contents, env values or cypher query text (hash + length only).
- Production git use is only `ls-tree`, `cat-file`, `rev-parse`, `merge-base`, `log`, `ls-files`: no checkout, worktree,
  archive, status or diff, no filters or textconv, no lazy fetch (`GIT_NO_LAZY_FETCH=1` + `-c protocol.allow=never`: a
  partial clone fails cleanly) and `--no-show-signature` on `log` (never run `gpg.program`).
- Index output must stay deterministic (stable ids = hash(repo, path, kind, qname, ordinal); sorted output).
- Layers and allowed imports are enforced by `test/architecture.test.ts`: a new src file needs an entry in its map, and
  its list of known violations may only shrink.

## Code graph (MCP server `codegraph`)

This repo can be registered with its own server (`scripts/claude-register`; `.mcp.json` is local, not versioned). When planning a change call `estimate_change`;
before editing shared code call `impact`; run the tests from `tests_for` first. Signals beat the S/M/L/XL size.
