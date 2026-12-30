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

`npm audit` reports none. Two fixes rely on `overrides` in `package.json`, because the direct
dependencies do not accept the fixed versions yet; remove each one when its parent does:

- `cmake-js` 9 (brings `tar` 8) under `@ladybugdb/core`. Only used to compile LadybugDB when there is
  no prebuilt binary, never at runtime; that fallback now needs Node >= 22.22.2.
- `node-forge` 1.5.0 and `axios` 1.22.0 under `@sonar/scan` (development only).

`overrides` apply to installs of this repository (`npm ci`), not to people who install from npm. Their `npm audit`
may report `tar` (high) through `@ladybugdb/core` > `cmake-js`. It is build tooling, unused when a prebuilt binary exists.

The published package depends only on `@ladybugdb/core`. The other libraries are bundled into `dist/` (listed in
`dist/THIRD_PARTY_LICENSES.txt`), so a consumer's `npm audit` does not see them: fixes for them ship as new releases of
this package, and CI audits them here, development dependencies included.
