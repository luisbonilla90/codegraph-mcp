# Contributing

```sh
nvm use 22            # tests need Node >= 22.18 (type stripping); dist runs on >= 18
npm ci
npm test              # build + all tests
npm run test:coverage # gate: lines 98 / branches 97 / functions 100 on src/
npm run typecheck
npx -y @biomejs/biome@1.9.4 check src test scripts
```

Optional static analysis: `npm run sonarQube` (starts SonarQube in Docker bound to 127.0.0.1:9000 and leaves it
running; without Docker it prints a warning and exits). Report: `.sonar/report.md`. Stop it with
`docker compose -f docker/sonar.compose.yml stop`.

Rules that every change must keep (details in `CLAUDE.md`):

- never store or return source code;
- no network, never execute repository code;
- domain code never writes Cypher (add a `GraphReader` method and implement it in the adapter);
- index output stays deterministic (use `byCodeUnit` from `src/utilities/compare.ts` for sorting);
- a new source file goes in its layer folder under `src/` and needs an entry in `test/architecture.test.ts`.

Commit messages follow Conventional Commits (`fix(queries): ...`).
