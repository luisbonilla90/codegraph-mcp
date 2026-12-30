# Using the code graph from Claude Code

## Setup (once per machine)

Full guide, with requirements and troubleshooting: [setup.md](setup.md).

`npm ci && npm run build`. The graph lives in embedded LadybugDB files under `$CODEGRAPH_HOME/ladybug`
(no server, no network).

## Per project

```sh
scripts/claude-register /path/to/project [repo-id]   # writes .mcp.json, indexes, loads the store
```

Then paste this into the project's `CLAUDE.md`:

```markdown
## Code graph (MCP server `codegraph`)

A graph of this repo (functions, classes, calls, references, inheritance, imports, git churn
and co-change) is available through the `codegraph` MCP tools. It re-indexes itself when files change.

- **Planning a feature or bugfix**: call `estimate_change` with the entities/files you expect to touch.
  Report its size, reasons and `crossModule`/`hiddenCoupling` signals in the plan. Treat the S/M/L/XL
  size as a rough guide; the signals carry the real information. For a file target (no `name`),
  `maxCyclomatic` and `exportedTargets` describe the entities it declares.
- **Before editing a function, class or shared file**: call `impact` (default depth 3). If dependents
  live in other modules or the target is exported, check those call sites before changing signatures.
- **Locating code**: prefer `find_entity` over grep for symbol lookups; use `dependencies` to see what a
  function relies on before moving or rewriting it.
- **After the change**: run the tests listed by `tests_for` / `estimate_change.testsToRun` first. Tests are searched
  at any distance and listed closest first (up to 200); with `truncated` / `testsTruncated` the list is incomplete, so
  run the whole suite before trusting it. `impact.summary.depthLimited` means there are dependents beyond `depth`.
- **Before opening a PR (or to review a branch)**: call `diff_vs_base`; check `brokenDependents` and
  `edges.sideEffects` first, then the `entities.modified` with `change: "signature"` (call `impact` on them), then run
  `testsToRun`. `files.outsideGraph` above 0 means that many committed files changed that the graph does not cover
  (docs, config, other languages, skipped sources, submodule pointers): review them by hand. Uncommitted changes to such
  files are not counted.
- **Branches in other git worktrees**: pass `worktree` (absolute path of the worktree) to any codegraph tool. Each
  answer starts with a `codegraph: {...}` line naming the root, branch and commit examined: check it. Without
  `worktree` only the configured root is examined; without that line, the worktree was not examined.
- **Ad-hoc questions** (cycles, hotspots, largest functions): `cypher_read` (LadybugDB Cypher: one `CodeNode`
  table, filter on `kind`; `startLine`/`endLine`).
- The graph covers JS/TS and Python (`.py`). A method call on a value of unknown type (`gate.authorize()` on a
  parameter) is linked by name alone as `MayCall`: `impact` lists those callers apart, in `possibleCallers`, one item
  per caller and line (`calls` holds the methods it may reach; production code before tests), and they may be wrong, so
  check the call site. Calls into libraries, calls to standard JavaScript or Python method names
  (Python dunders too) and calls with more than 8 candidates have no edge, so treat "no dependents" as "none found", not proof.
  When such a call exists, the methods of that name are marked (`Method` property `inference`: `common-name` or
  `many-candidates`) and `impact` lists the marked targets in `possibleCallers.excluded` (`name`, `file`, `reason`; for a
  class or file target, the methods in it): for those, no `possibleCallers` does not mean nobody calls, so search the call
  sites. A method without the mark had no call skipped for its name. Python v1 has no type inference: `x.m()` and `self.a.m()` are `Call` only
  when the code states the class (an annotation such as `x: Gate` or `Optional[Gate]`, `x = Gate()`, `with Gate() as x`
  when `__enter__` returns `self`, `self.a = Gate()` or an annotated parameter, `Gate().m()`). A name or attribute with
  two types, or bound in a way that is not understood, stays untyped and its calls only get `MayCall`; return types,
  generics, protocols, `isinstance` and assignments to an attribute from outside its class are not read. Python v1 also
  does not follow re-exports through `__init__.py`, skips calls in default arguments and
  class-base expressions, resolves imports only from the repo root and `src/` (other roots, e.g. `src/python/`, show
  up as external), does not bind `__all__` or star-import names, skips `.pyi` and ignores dynamic calls. Test files:
  `test_*.py` and `*_test.py` are entries for `tests_for`; `conftest.py` and helpers are not. A reached helper is
  replaced by the entries that import it; one no entry imports (e.g. `conftest.py`) is listed itself.
```

## Git worktrees

`diff_vs_base` and every other tool look at the directory the server was started on. Work on a branch in a linked
worktree is visible only when `worktree` is passed; the `notice` in the first line of the answer warns about it. See
[Git worktrees](../README.md#git-worktrees) for the line's fields and where the indexes live. Reconnect sessions after
upgrading: an older server ignores `worktree` and answers about its own root, with no `codegraph:` line.

## Useful Cypher (`cypher_read`)

```cypher
// Hotspots: complex functions in frequently changed files
MATCH (f:CodeNode)-[:CONTAINS*1..6]->(n:CodeNode) WHERE f.repo = $repo AND f.kind = 'File' AND n.cc >= 10
RETURN n.file AS file, n.qname AS qname, n.cc AS cc, f.commits AS commits ORDER BY commits * cc DESC LIMIT 15

// Import cycles between files (length 2-4)
MATCH p = (a:CodeNode)-[:IMPORTS*2..4]->(a) WHERE a.repo = $repo AND a.kind = 'File'
  AND all(r IN relationships(p) WHERE r.typeOnly IS NULL OR r.typeOnly = false)
RETURN properties(nodes(p), 'file') AS cycle LIMIT 10

// Most depended-upon entities
MATCH (n:CodeNode) WHERE n.repo = $repo AND n.fanIn IS NOT NULL
RETURN n.file AS file, n.qname AS qname, n.fanIn AS fanIn ORDER BY fanIn DESC LIMIT 15

// Calls inferred by method name (unknown receiver type; candidates = methods sharing that name). Lines are 0-based
MATCH (c:CodeNode)-[r:MAY_CALL]->(n:CodeNode) WHERE n.repo = $repo
RETURN c.file AS file, r.line AS line, coalesce(n.qname, n.name) AS calls, r.candidates AS candidates
ORDER BY file, line, calls LIMIT 50

// Dead-code candidates: no inheritance or possible call in, and no call/reference from non-test code
MATCH (n:CodeNode)
WHERE n.repo = $repo AND n.kind IN ['Function', 'Method', 'Class', 'Interface', 'Type', 'Enum'] AND n.isTest = false
  AND NOT EXISTS { MATCH (:CodeNode)-[:EXTENDS|IMPLEMENTS|MAY_CALL]->(n) }
  AND NOT EXISTS { MATCH (c:CodeNode)-[:CALLS|REFERENCES]->(n) WHERE c.isTest = false }
RETURN n.file AS file, n.qname AS qname, n.kind AS kind, n.exported AS exported ORDER BY file, qname LIMIT 50

// Schema
CALL show_tables() RETURN name
```

Caveats when reading these metrics:

- `fanIn`/`fanOut` count only calls and references, not inheritance: an interface that is only extended or
  implemented (e.g. `GraphWriter`) has `fanIn` 0. That is why the dead-code query checks `EXTENDS`/`IMPLEMENTS`.
- `fanIn`/`fanOut` exist only on entities; they are `null` on `File` nodes.
- `fanIn` includes callers from tests, so it overstates how coupled production code is.
- `CO_CHANGES` needs git history: with few commits it carries no signal.
- History is read once per HEAD and UTC day in a running process, and kept in memory only. A change to a
  `.gitattributes` file (marking files as binary, say) shows in it after the next commit, day or restart.
- History (`commits`, `churn`, `CO_CHANGES`) follows renames as git detects them, by similarity: a file moved and
  rewritten in one commit counts as new, a split file keeps its history in one part only, and two files that swap names
  in one commit keep the history of the path. With parallel branches the order is approximate. A file deleted and
  later recreated under the same name shares its history, also if the new one is then renamed. When a subfolder is
  indexed, a file moved in from outside it starts there, the move counting as a commit that adds all its lines.
- `MAY_CALL` is inferred by name: `fanIn`/`fanOut`, `dependencies`, `tests_for`, `diff_vs_base` and the
  `estimate_change` score ignore it.
- The dead-code list is candidates only: exported API and dynamic use are not edges, and calls on values of unknown
  type are only guessed (not for standard method names, more than 8 candidates, or destructured methods; `n.inference`
  is set on methods that had a call skipped for the first two reasons).
