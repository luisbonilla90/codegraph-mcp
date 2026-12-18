# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub:
**Security → Report a vulnerability** on this repository. Do not open a public issue.
Expect an answer within a few days. This is a small, maintained-on-best-effort project.

## Scope and guarantees

The server is designed so that it never stores or returns source code, makes no network
requests at runtime, never executes code from the indexed repository, and only runs a fixed
set of read-only `git` commands. See the "Hardened" section of the README and `CLAUDE.md`
for the full list of rules. Bypasses of those rules (for example a `cypher_read` query that
passes `assertSafeReadQuery` but writes or reads files) are in scope.

## Known advisories

`npm audit` reports these; they are not fixed yet:

- `zod` 3.x (high): bundled into `dist/`. Fixing it needs a migration to zod 4.
- `tar` (high): transitive dependency of `@ladybugdb/core` build tooling (`cmake-js`); it is not
  used at runtime. Needs a major bump upstream.
- `node-forge` (low): development tooling only.
