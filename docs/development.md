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

## Runtime configuration

The plugin has no config file of its own. Precedence: Paseo provider `env` in `$PASEO_HOME/config.json` overlays the daemon environment for that provider's sessions and CLI calls; Plugin Settings (`shared/preferences.ts`, zod-validated with defaults) override built-in defaults; daemon environment variables below override the path defaults in `server/storage/paths.ts`.

Daemon environment variables the plugin reads:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PASEO_HOME` | `~/.paseo` | Daemon home; registry under `paseo-subscriptions/data/` |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Main Claude login home |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` | unset (follows `CLAUDE_CONFIG_DIR`) | Main Claude credential store; set-but-empty means `~/.claude` |
| `CODEX_HOME` | `~/.codex` | Main Codex home |
| `GROK_HOME` | `~/.grok` | Main Grok home |
| `GROK_AUTH_PATH` | `$GROK_HOME/auth.json` | Main Grok login file (main login only) |
| `CURSOR_CONFIG_DIR` | `$XDG_CONFIG_HOME/cursor`, else `~/.cursor` | Main Cursor settings folder |
| `XDG_CONFIG_HOME` | `~/.config` | Cursor login mirror root |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Main Pi agent directory (`~` expands to home) |
| `PI_COMMAND`, `PI_ACP_PI_COMMAND` | `pi` | Pi binary when `config.json` sets no command |
| `ZEROSUB_LAUNCHER_DIR` | `~/.claude-config` | Claude launcher/home parent; when set, scripts stay there instead of `$PASEO_HOME/paseo-subscriptions/bin` |
| `ZEROSUB_PI_DIR` | `~/.pi-config` | Pi launcher/home parent |
| `PASEO_CLI` | `paseo` | Migration script only: CLI for the plugin preflight |

Provider sessions also inherit the daemon environment (`HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy`, `NO_PROXY`/`no_proxy`, `PATH`, `HOME`, and each provider's own auth variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `CURSOR_API_KEY`). Added accounts blank the overriding auth variables listed per adapter so the daemon login cannot leak into them. No secret is read only from a plugin-specific variable: API keys for added accounts are entered in the UI and stored owner-only in the account home (`azure.json`, `bedrock.json`, Claude/Pi settings), never in `config.json` or the registry.

Verify configuration: `paseo plugin logs paseo-subscriptions` shows the startup line (`data`, `launcher`, `pi` paths and `autoSwitch`/`paidApiFallback`/`shareMcpSignIns`). Provider commands come from `$PASEO_HOME/config.json` `agents.providers.<id>.command` (array); an invalid command is logged and ignored in favour of the PATH name.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).
