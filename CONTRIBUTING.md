# Contributing

See [docs/development.md](docs/development.md) for setup, layout, and the full
command list. The short path:

```bash
bun install --frozen-lockfile
bun run verify        # everything CI runs except the online `bun audit`
```

- Bun 1.4.5 and Node 22.20.0, exactly.
- Before opening a pull request, `bun run verify` must pass and the client bundle must stay within [its budget](docs/development.md#client-bundle-budget).
- Tests sit beside their modules (`*.test.ts`). Suites that cross features live in `server/integration/` and share fixtures from `server/testing/`. Copy a neighbouring test's setup for a new module.
- Change `bun.lock` only through `bun install`, as described in [Dependencies](docs/development.md#dependencies).
- Report security issues as described in [SECURITY.md](SECURITY.md), not in a public issue.
