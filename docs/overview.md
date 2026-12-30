# What codegraph-mcp is

codegraph-mcp is a local [MCP](https://modelcontextprotocol.io) server that turns a code repository into a graph and lets
an AI agent, such as Claude Code, ask questions about it: what breaks if I change this, what does it depend on, which
tests should I run, how risky is this change.

It covers JavaScript, TypeScript and Python. Everything runs on your machine: the server makes no network requests,
never executes code from the indexed repository, and never stores or returns source code.

To install it, see [setup.md](setup.md). For the agent workflow and Cypher examples, see [claude-code.md](claude-code.md).

## How it works

```text
source files + git history  ->  JSON index  ->  LadybugDB graph  ->  MCP tools  ->  agent
```

1. **Index.** JS/TS is resolved with the TypeScript compiler API; Python is parsed with tree-sitter, without type
   inference. The result is a JSON file with entities (functions, classes, methods, types) and their relationships.
2. **Graph.** The index, plus git churn and co-change data, is loaded into LadybugDB, an embedded graph database (the
   maintained fork of Kùzu). It runs inside the server process, with one file per repository and no separate server.
3. **Queries.** The agent calls MCP tools over stdio. Before a query, the server checks whether files or `HEAD` changed
   and re-indexes only if they did. A successful check is reused for 250 ms; `diff_vs_base` always checks.

The JSON index is the source of truth. The graph is always rebuilt from it, so deleting the graph loses nothing.

## What each tool reads

| Tool | JSON index | LadybugDB |
|---|---|---|
| `find_entity`, `impact`, `dependencies`, `estimate_change`, `tests_for`, `cypher_read` | | yes |
| `list_file_entities`, `list_entity_relationships` | yes | |
| `diff_vs_base` | yes: compares the base commit's index with the current one | only to suggest tests to run |
| `index` | writes it | reloads it |

With `CODEGRAPH_BACKEND=none` LadybugDB is off. The tools that read the JSON index keep working (`diff_vs_base` without
test suggestions) and the six graph tools answer that the store is disabled.

The database sits behind a small interface (`src/contracts/store.ts`), so another one can be added without touching the
query logic.

## Where data lives

Everything is under `~/.codegraph` (change it with `CODEGRAPH_HOME`); nothing is written inside your repository.

| Path | Content |
|---|---|
| `indexes/` | JSON index, freshness state and cached base indexes for `diff_vs_base` |
| `ladybug/` | one graph file per repository |
| `logs/` | JSON Lines logs, without source code or query text |

Registering a project with Claude Code does add a `.mcp.json` file to it. That file contains paths of your machine, so
do not commit it.

## Privacy

Tool results contain names, file paths, line numbers and metrics. They go to whatever model your MCP client uses.
Source code is not part of them.

## Limits

- A method call on a value of unknown type (`gate.authorize()` on a parameter), in JS/TS and Python, is inferred by
  method name as a `MAY_CALL` link, which may be wrong. These links show up in `impact` (as `possibleCallers`, which
  `estimate_change` counts), `list_entity_relationships` (as `MayCall`) and `cypher_read`. The dependents that `impact`
  lists, `tests_for`, `dependencies` and `diff_vs_base` do not follow them.
- There is no such link for a standard method name of the language, for a name that more than 8 repository methods
  share, or for a plain call such as `callback()` on a parameter. Read "no dependents" as "none found".
- Calls into libraries are not in the graph. A library object that is not recognized as one can still get a
  `MAY_CALL` link to a repository method with the same name.
- Python calls on an object, such as `x.m()` or `self.a.m()`, are `Call` links only when the code states the class of
  the receiver (annotation, constructor or `with`).
- The S/M/L/XL size of `estimate_change` is a heuristic and is not calibrated; rely on the signals next to it.
- `diff_vs_base` detects entities modified in place from hashes of their tokens. Changes outside any entity (imports,
  top-level constants) and comment-only edits show only as a modified file; an entity moved to another file is removed + added.

The [README](../README.md) has the full list of tools, options and limits.

## License

MIT, see [LICENSE](../LICENSE). The project derives from
[CartographAI/mcp-server-codegraph](https://github.com/CartographAI/mcp-server-codegraph) (Copyright 2025 Cartograph);
the changes are Copyright 2026 Luis Bonilla. You may use, modify and redistribute it, also commercially, as long as you
keep both copyright notices and the license text. It comes without warranty.
