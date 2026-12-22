# Changelog

## Unreleased

- Security: `zod` 4 (`zod-to-json-schema` removed), `tar` 8 and `node-forge` 1.4.5 through `overrides`;
  `npm audit` is clean and CI now fails on `high`.
- `@modelcontextprotocol/sdk` 1.32.3.
- `npm run sonar` is now `npm run sonarQube`; without Docker it warns and exits 0.
- Renamed the project from mcp-server-codegraph to codegraph-mcp (package, command, server name and index-repo tarball).
- Docs: project overview (`docs/overview.md`) and setup guide (`docs/setup.md`).
- Fix: with newer git, a partial clone's unavailable blob sizes (`BAD`) no longer make `diff_vs_base` treat the base commit as empty; it reports the missing objects.
- Fix: a long-lived server stopped answering graph queries ("buffer pool is full"); each read now uses its own connection.

## 0.4.0-hardened

- First standalone release (derived from CartographAI/mcp-server-codegraph, MIT).
- Deterministic sorting via code-unit comparator (`src/compare.ts`).
- `@modelcontextprotocol/sdk` 1.32.2.
- SonarQube tooling (`npm run sonar`); static-analysis issues fixed (0 bugs, 0 vulnerabilities, 0 smells).
- CI workflow, security policy.
