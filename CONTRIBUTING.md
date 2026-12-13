# Contributing

See [docs/development.md](docs/development.md) for setup, layout, and the full
command list. The short path:

```bash
bun install --frozen-lockfile
bun run verify        # toolchain guard + guards + preflight + lint + format check + typecheck + mobile audit + tests + SBOM (exactly CI, minus online `bun audit`)
```

- Prerequisites: Bun 1.4.5 (`.bun-version`), Node 22.20.8 exact (`.nvmrc` — a patch bump fails `guard:toolchain` by design; run `nvm install && nvm use`). No services or native toolchains, except `sqlite3` for the Antigravity copy tests (skipped silently without it; see [docs/development.md](docs/development.md)).
- Single test: `bun run test:one -- path/to/file.test.ts` (add `-t 'name'` for one case).
- Watch mode: `bun run test:watch -- path/to/file.test.ts` (Ctrl-C to exit). Preflight: `bun run guard:toolchain` (or `bun --version && node --version` printing `1.4.5` / `v22.20.8`), then `bun run preflight` after install (names a missing/stale `node_modules` instead of failing minutes into the SBOM suite; see [docs/development.md](docs/development.md)).
- Before opening a PR: `bun run verify` passes, no `.context/` paths staged
  (`bun run guard:context`), client bundle stays within budget
  (`client/bundle.test.ts` — raise only with a measured reason, see
  [docs/development.md](docs/development.md)).
- Tests sit beside their modules (`*.test.ts`); cross-feature server suites in
  `server/integration/`, shared fixtures in `server/testing/`. Copy a sibling
  test's setup when adding a module — there is no generator.
- Regenerate nothing by hand: `bun.lock` changes only via `bun install` (frozen by default in `bunfig.toml`; flip `frozenLockfile` to regenerate, then back);
  SBOM via `bun run sbom -- --out sbom.cdx.json`.
- Security reports: follow [SECURITY.md](SECURITY.md), do not open a public issue.
