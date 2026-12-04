# codegraph-hardened

MCP server that indexes JS/TS repos (TypeScript compiler API) into a JSON graph and a Neo4j projection
for Claude Code. Read `README.md` (architecture, env vars) and `docs/claude-code.md` (workflow, Cypher).

## Commands

```sh
source ~/.nvm/nvm.sh && nvm use 22.23.5   # tests need Node >= 22.18 (type stripping); dist runs on >= 18
npm test                 # build + all tests (Neo4j integration runs if ~/.codegraph/neo4j.env exists)
npm run test:coverage    # gate: lines 98 / branches 97 / functions 100 on src/
npm run typecheck
npx -y @biomejs/biome@1.9.4 check src test    # lint/format (pre-commit uses the same version)
docker compose -f docker/compose.yml --env-file docker/.env up -d   # Neo4j on 127.0.0.1:7494/7707
node dist/index.js --sync <repo>               # re-index + reload Neo4j
```

## Layout

config (CLI/env, Neo4j settings) · walk (file discovery) · ts-indexer (builtin indexer) · git (history) ·
indexer (dispatch builtin/binary, atomic write) · neo4j (driver wrapper, projection) · queries (curated
Cypher) · sync (freshness, lock) · server (MCP tools) · cli. binary/sandbox/mirror: optional macOS binary path.

## Rules

- Never store or return source code (no `content` in index, Neo4j or tool output).
- No network except loopback Neo4j; never execute repo code (no `require` of repo configs).
- Graph queries stay read-only; projection writes only through `loadProjection`.
- Index output must stay deterministic (stable ids = hash(repo, path, kind, qname, ordinal); sorted output).

## Code graph (MCP server `codegraph`)

This repo is registered with its own server (`.mcp.json`). When planning a change call `estimate_change`;
before editing shared code call `impact`; run the tests from `tests_for` first. Signals beat the S/M/L/XL size.
