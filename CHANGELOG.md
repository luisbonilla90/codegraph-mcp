# Changelog

## 0.4.0

- Fix: moving a file no longer drops its git history. Renames are followed (`git log -M`), so commits made under earlier
  names count for the current one; a move with no line changed counts neither as a commit nor for co-change. Paths with
  spaces, tabs, newlines or non-ASCII characters now get their history too; stores are reloaded once.
- Faster re-index: a running process reads the git history again only when HEAD, the UTC day or the repository's git
  settings change (about 1 s less per re-index on a repo of 700 files). The 180-day window now starts at midnight UTC.
- Python: `x.m()` and `self.a.m()` are `Call` links, no longer only `MayCall`, when the code states the class of the
  receiver (annotation, constructor, `with`), so `impact`, `tests_for` and `dependencies` follow them; existing indexes
  are rebuilt once.
- **Breaking:** `tests_for` answers `{ tests, total, truncated }` instead of a list; read `.tests`.
- Test lists are no longer cut silently: tests are searched over the whole call graph (not only up to `depth`), listed
  closest first, capped at 200 instead of 60, and `impact`, `estimate_change` and `diff_vs_base` add `testsTotal` and
  `testsTruncated`. In `diff_vs_base` a cut also sets `truncated`.
- A path left out of the index by a rule answers `Not indexed: <path> (<reason>)` instead of `File not found` (or
  `Entity not found`), for paths inside the root only.
- `diff_vs_base`: an automatically picked base that shares no history with `HEAD` is skipped for the next default name;
  the answer adds `base.skipped` and a note. `base` and `CODEGRAPH_BASE_BRANCH` are never replaced.
- A file that disappears from a worktree during a call gives `the worktree changed while being examined; retry`
  instead of a raw file error.
- Every `error` and `guard.reject` log event of a tool carries a `code`.
- Fix: `estimate_change` on a whole file took no complexity or exports from it, so a file could score below one of its
  own functions; `maxCyclomatic` and `exportedTargets` now come from the entities of the file.
- Fix: `estimate_change` could report as `hiddenCoupling` a file linked in code that was past the cap of a list, or a test
  found beyond `depth`; it now compares against every dependent, importer and test found, and counts every importer.
- `impact` adds `summary.depthLimited`: there are dependents beyond `depth`.
- `impact` adds `possibleCallers.excluded`: targets for which calls by name were not inferred (`common-name` or
  `many-candidates`), so no possible callers is not proof; existing indexes are rebuilt once.
- `diff_vs_base` adds `files.outsideGraph`: files with committed changes that the graph does not cover (uncommitted
  changes are not counted).
- `estimate_change` says `no test found before the search limit`, and does not score it, when the search for tests was cut.
- Python: `x.m()` and `self.a.m()` are `Call` links, no longer only `MayCall`, when the code states the class of the
  receiver (annotation, constructor, `with`), so `impact`, `tests_for` and `dependencies` follow them; existing indexes
  are rebuilt once.
- Fix: queries no longer answer from an outdated graph after a failed re-index or an edit: a freshness check is now
  reused only after a success, for 250 ms (was 2 s) counted from when the files were read.
  A re-index that failed or was killed, and `--index-only`, are followed by a new re-index, also when the files are
  back as they were; until then a failed one reports `commit` and `dirty` as null.
- Every tool takes an optional `worktree` (absolute path of a registered git worktree of the repo), with its own index
  under `$CODEGRAPH_HOME/worktrees/`.
- Answers sent to MCP clients start with a `codegraph: {...}` line naming the root, branch and commit examined; a client
  that parses the answer must skip it. Existing indexes are rebuilt once (the state records `dirty`).
- Tools reject unknown arguments instead of ignoring them, including `index`.
- Calls on values without a known type (`gate.authorize()` on a parameter), in JS/TS and Python, are inferred by method
  name as `MayCall` links (`MAY_CALL` in the graph); `impact` lists them as `possibleCallers` and `estimate_change` counts them; existing indexes are rebuilt once.
- Fix: a source file with one line over 1000 chars was left out of the index as minified; now only files where such lines
  hold more than half of the first 64 KB are; existing indexes are rebuilt once.
- `diff_vs_base` reports entities changed in place (`entities.modified`, `signature` or `body`); existing indexes are rebuilt once.
- First release on npm: `npm install -g --allow-scripts=@ladybugdb/core @luisbonilla90/codegraph-mcp`.
- Removed: the optional external `graph` binary indexer (macOS arm64) and `scripts/install-binary.sh`, so Rust is no longer
  indexable. `CODEGRAPH_INDEXER` accepts only `builtin` (any other value is an error); `CODEGRAPH_BINARY`,
  `CODEGRAPH_BINARY_SHA256`, `CODEGRAPH_SANDBOX` and `CODEGRAPH_INDEX_TIMEOUT_MS` are ignored.
  If you used it, run `codegraph-mcp --sync <directory>` once per repository to replace its old index.
- The package depends only on `@ladybugdb/core`; everything else is bundled into `dist/`. Source maps are not published.
- `dist/THIRD_PARTY_LICENSES.txt`, generated by the build, carries the licenses of the redistributed packages.
- Security: `zod` 4 (`zod-to-json-schema` is no longer a direct dependency), `tar` 8, `node-forge` 1.5.0 and `axios` 1.22.0 through `overrides`;
  `npm audit` is clean and CI now fails on `high`.
- `@modelcontextprotocol/sdk` 1.32.3.
- `npm run sonar` is now `npm run sonarQube`; without Docker it warns and exits 0.
- Renamed the project from mcp-server-codegraph to codegraph-mcp (package, command, server name and index-repo tarball).
- Docs: project overview (`docs/overview.md`) and setup guide (`docs/setup.md`).
- Fix: with newer git, a partial clone's unavailable blob sizes (`BAD`) no longer make `diff_vs_base` treat the base commit as empty; it reports the missing objects.
- Fix: a long-lived server stopped answering graph queries ("buffer pool is full"); each read now uses its own connection.
- Fix: `--sync` on a path that is a regular file wrote and loaded an empty graph; a missing path or a file now fails with
  `Not a directory: <path>` on every entry point, without creating anything.
- Fix: without a graph store, the `index` tool now takes the sync lock, records the sync state (the next query no longer
  re-indexes) and logs `index.build` and `sync`.
- Fix: `--index-only` writing the repo's own index takes the sync lock, so it cannot overwrite a newer one.
- Fix: a server closed while indexing no longer leaves its lock file and partial build directory behind.
- The sources are organised in layers (`clients`, `managers`, `engines`, `access`, `utilities`, `contracts`), with no behaviour change.

## 0.4.0-hardened

- First standalone release (derived from CartographAI/mcp-server-codegraph, MIT).
- Deterministic sorting via code-unit comparator (`src/compare.ts`).
- `@modelcontextprotocol/sdk` 1.32.2.
- SonarQube tooling (`npm run sonar`); static-analysis issues fixed (0 bugs, 0 vulnerabilities, 0 smells).
- CI workflow, security policy.
