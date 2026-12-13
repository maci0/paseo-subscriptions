# Development

[All guides](../README.md#guides)

## Build and test

```bash
git clone https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile
paseo plugin install "$(pwd)"   # run the working copy

bun run lint           # Biome linter (recommended preset plus explicit-any, secret, and hook-factory gates)
bun run format         # Biome formatter (write); `bun run format:check` verifies without writing
bun run check          # lint + format check + typecheck, as CI runs them
bun run typecheck      # client and server bundles, separately
bun run test           # .context guard first, then routing, failover, limit detection, usage, resets, forks
bun run audit:mobile   # no DOM/HTML in client code
bun run sbom -- --out sbom.cdx.json  # CycloneDX inventory from bun.lock (offline, no extra dependency); reproducible with SOURCE_DATE_EPOCH
paseo plugin reload paseo-subscriptions
paseo plugin logs paseo-subscriptions
```

Toolchain is pinned in `packageManager`/`engines` (`package.json`) and `.tool-versions`: Bun 1.4.5, Node 22.20.8 (for `@types/node`). Install with `--frozen-lockfile` so `bun.lock` is honoured, not drifted.

`bun run guard:context` runs first in `bun run test` and rejects tracked or staged paths under `.context/`. `bun run guard:history` rejects such paths in any commit since `origin/main`. Keep local scratch out of the repository. The guard works everywhere without local hooks.

Client bundle budget: `client/bundle.test.ts` fails if the daemon's cjs client bundle exceeds 395,395 bytes raw / 84,879 gzipped (measured baseline). The daemon builds one file with no splitting, so that bundle is what every client downloads and parses on load. Raise the budget only with a measured reason.

CI (`.github/workflows/ci.yml`) runs Biome lint and format check, typecheck, and tests on every push and pull request; all are blocking.

## Code layout

- `index.client.tsx` registers the React Native UI. Under `client/`, `accounts/` contains the dashboard and sign-in forms, `composer/` the account controls and `settings/` the preferences. Commands, timeline rows, shared controls and the store live at the root.
- `index.server.ts` registers the RPC handlers. In `server/`, `server/service.ts` coordinates `providers/` (CLI and cloud adapters), `routing/` (account selection, failover and continuations), `storage/` (registry, account homes and launchers), `usage/` (readings and budgets) and `runtime/` (processes and proxies).
- `shared/` defines RPC contracts, view models, preferences and formatting.
- Tests sit beside their modules. Cross-feature server suites live in `server/integration/` and share fixtures from `server/testing/`.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).
