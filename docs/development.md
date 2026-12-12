# Development

[All guides](../README.md#guides)

## Build and test

```bash
git clone https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile
paseo plugin install "$(pwd)"   # run the working copy

bun run typecheck      # client and server bundles, separately
bun run test           # .context guard first, then routing, failover, limit detection, usage, resets, forks
bun run audit:mobile   # no DOM/HTML in client code
paseo plugin reload paseo-subscriptions
paseo plugin logs paseo-subscriptions
```

`bun run guard:context` (also runs first inside `bun run test`) fails when any tracked or staged path sits under `.context/`, and `bun run guard:history` fails when any commit since `origin/main` contains one. Keep local scratch out of the repository; the guard works on any machine, no local hook needed.

## Code layout

- `index.client.tsx` registers the React Native UI. Under `client/`, `accounts/` contains the dashboard and sign-in forms, `composer/` the account controls and `settings/` the preferences. Commands, timeline rows, shared controls and the store live at the root.
- `index.server.ts` registers the RPC handlers. In `server/`, `server/service.ts` coordinates `providers/` (CLI and cloud adapters), `routing/` (account selection, failover and continuations), `storage/` (registry, account homes and launchers), `usage/` (readings and budgets) and `runtime/` (processes and proxies).
- `shared/` defines RPC contracts, view models, preferences and formatting.
- Tests sit beside their modules. Cross-feature server suites live in `server/integration/` and share fixtures from `server/testing/`.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).
