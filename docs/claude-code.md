# Using the code graph from Claude Code

## Setup (once per machine)

Embedded store (LadybugDB, no server): nothing to set up besides `npm ci && npm run build`; register projects
with `CODEGRAPH_BACKEND=ladybug scripts/claude-register …`.

Neo4j (server; adds Neo4j Browser/Bloom):

```sh
cp docker/.env.example docker/.env            # set NEO4J_PASSWORD
docker compose -f docker/compose.yml --env-file docker/.env up -d
umask 077; printf 'NEO4J_URI=bolt://127.0.0.1:7707\n%s\n' "$(grep ^NEO4J_PASSWORD= docker/.env)" > ~/.codegraph/neo4j.env
npm ci && npm run build
```

## Per project

```sh
scripts/claude-register /path/to/project [repo-id]   # writes .mcp.json, indexes, loads the store
CODEGRAPH_BACKEND=ladybug scripts/claude-register /path/to/project   # same, embedded store
```

Then paste this into the project's `CLAUDE.md`:

```markdown
## Code graph (MCP server `codegraph`)

A graph of this repo (functions, classes, calls, references, inheritance, imports, git churn
and co-change) is available through the `codegraph` MCP tools. It re-indexes itself when files change.

- **Planning a feature or bugfix**: call `estimate_change` with the entities/files you expect to touch.
  Report its size, reasons and `crossModule`/`hiddenCoupling` signals in the plan. Treat the S/M/L/XL
  size as a rough guide; the signals carry the real information.
- **Before editing a function, class or shared file**: call `impact` (default depth 3). If dependents
  live in other modules or the target is exported, check those call sites before changing signatures.
- **Locating code**: prefer `find_entity` over grep for symbol lookups; use `dependencies` to see what a
  function relies on before moving or rewriting it.
- **After the change**: run the tests listed by `tests_for` / `estimate_change.testsToRun` first.
- **Ad-hoc questions** (cycles, hotspots, largest functions): `cypher_read`, always filtering `{repo: $repo}`.
- The graph covers JS/TS only. Calls through untyped values or into libraries are not edges, so treat
  "no dependents" as "none found", not proof.
```

## Useful Cypher (`cypher_read`)

```cypher
// Hotspots: complex functions in frequently changed files
MATCH (f:File {repo: $repo})-[:CONTAINS*]->(n:CodeNode) WHERE n.cc >= 10
RETURN n.file, n.qname, n.cc, f.commits ORDER BY f.commits * n.cc DESC LIMIT 15

// Import cycles between files (length 2-4)
MATCH p = (a:File {repo: $repo})-[:IMPORTS*2..4]->(a) RETURN [n IN nodes(p) | n.file] AS cycle LIMIT 10

// Most depended-upon entities
MATCH (n:CodeNode {repo: $repo}) WHERE n.fanIn IS NOT NULL
RETURN n.file, n.qname, n.fanIn ORDER BY n.fanIn DESC LIMIT 15
```
