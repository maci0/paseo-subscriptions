# Contributing

See [docs/development.md](docs/development.md) for setup, layout and the full
command list. In short:

```bash
bun install --frozen-lockfile
bun run verify        # everything CI runs except `guard:history` and the online `bun audit`
```

- Use exactly Bun 1.5.0 and Node 22.20.0.
- Before opening a pull request, `bun run verify` must pass and the client bundle must stay within [its budget](docs/development.md#client-bundle-budget).
- Tests sit beside modules (`*.test.ts`). Suites that cross features are in `server/integration/` and share fixtures from `server/testing/`. For a new module, copy the setup of a neighboring test.
- Change `bun.lock` only through `bun install`, as described in [Dependencies](docs/development.md#dependencies).
- Report security issues as [SECURITY.md](SECURITY.md) says, never in public issues.
