# codegraph-hardened

MCP server that indexes JS/TS repos (TypeScript compiler API) into a JSON graph and a graph-store projection
(Neo4j or embedded LadybugDB, `CODEGRAPH_BACKEND`)
for Claude Code. Read `README.md` (architecture, env vars) and `docs/claude-code.md` (workflow, Cypher).

## Commands

```sh
source ~/.nvm/nvm.sh && nvm use 22.23.5   # tests need Node >= 22.18 (type stripping); dist runs on >= 18
npm test                 # build + all tests (LadybugDB contract always; Neo4j one if ~/.codegraph/neo4j.env exists)
npm run test:coverage    # gate: lines 98 / branches 97 / functions 100 on src/
npm run typecheck
npx -y @biomejs/biome@1.9.4 check src test    # lint/format (pre-commit uses the same version)
docker compose -f docker/compose.yml --env-file docker/.env up -d   # Neo4j on 127.0.0.1:7494/7707
node dist/index.js --sync <repo>               # re-index + reload the graph store
```

## Layout

config (CLI/env, store selection) · walk (file discovery) · ts-indexer (builtin indexer) · git (history) ·
indexer (dispatch builtin/binary, atomic write) · projection (backend-agnostic nodes/rels) · store (GraphReader/
GraphWriter port, cypher_read guard) · neo4j / ladybug (store adapters, one dialect each) · queries (domain
logic over the port, no Cypher) · sync (freshness, lock) · server (MCP tools) · cli. binary/sandbox/mirror: optional macOS binary path.

## Rules

- Never store or return source code (no `content` in index, Neo4j or tool output).
- Domain code never writes Cypher: add a GraphReader method and implement it in both adapters; the shared
  contract (`test/store-contract.ts`) must pass on both.
- No network except loopback Neo4j; never execute repo code (no `require` of repo configs).
- Graph queries stay read-only; the projection is written only through `GraphWriter.replaceRepo`.
- `cypher_read` goes through `assertSafeReadQuery` (src/query-guard.ts) inside each adapter's `rawQuery`;
  extend its allow-lists, never loosen the tokenizer rules (no `\`, no `;`, no adjacent quoted tokens).
- Index output must stay deterministic (stable ids = hash(repo, path, kind, qname, ordinal); sorted output).

## Code graph (MCP server `codegraph`)

This repo is registered with its own server (`.mcp.json`). When planning a change call `estimate_change`;
before editing shared code call `impact`; run the tests from `tests_for` first. Signals beat the S/M/L/XL size.
