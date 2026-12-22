# Development

[All guides](../README.md#guides)

## Prerequisites

- [Bun](https://bun.sh) 1.4.5 (`.bun-version`) and Node 22.20.0 (`.nvmrc`, run `nvm install && nvm use`). The pins are exact: a patch bump fails `bun run guard:toolchain`. `.tool-versions`, `packageManager`, `engines` and `@types/node` repeat them, and `scripts/toolchain-pins.test.ts` keeps them equal.
- `sqlite3` for the Antigravity copy tests, which skip silently without it. CI requires it.
- A Paseo 0.21.1+ daemon and 0.20.2+ client, only to run the plugin live.

## Build and test

```bash
git clone https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile

bun run check        # lint, format check and typecheck
bun run test         # .context guard and install preflight, then every test
bun run test:one -- server/usage/readings.test.ts    # one file; add -t 'name' for one test
bun run test:watch -- server/usage/readings.test.ts
bun run format       # Biome, writes
bun run verify       # everything CI runs except the online `bun audit`

paseo plugin install "$(pwd)"             # run the working copy
paseo plugin reload paseo-subscriptions
paseo plugin logs paseo-subscriptions
```

- `verify` runs, in order: toolchain guard, `.context` guard, install preflight, lint, format check, typecheck, mobile audit, tests and SBOM generation. Run it before a pull request.
- `test:one` skips the `.context` guard and preflight. If it reports `no license found`, the install is stale: run `bun run preflight` to see what differs.
- Tests run with `TZ=UTC` and `LC_ALL=C.UTF-8`, as in CI. A test that needs another zone sets it.
- `ZEROSUB_REAL_PS=1` enables the test that reads the real process list.
- `guard:context` rejects tracked or staged paths under `.context/`. `guard:history` rejects them in any commit since `origin/main`. Keep scratch files in `.context/` or `.scratch/`, which Git ignores.
- `audit:mobile` rejects DOM and HTML in `client/`.

CI runs `bun run verify`, then generates the SBOM again as its own step and fails on any `bun audit` advisory. `SOURCE_DATE_EPOCH` defaults to `0` in both, so the same source gives the same SBOM bytes.

### Dependencies

Direct dependencies and `overrides` are pinned exactly in `package.json`, with sha512 integrity in `bun.lock`. Only `esbuild` may run an install script (`trustedDependencies`). `scripts/package.test.ts` enforces both.

- `glob` 14.0.9 (GHSA-c6wh-w8c3-cv3g) and `semver@7.8.5` → 7.8.6 (GHSA-rfgr-cjwv-66j6) are security overrides. The second leaves 6.x consumers alone.
- `@getpaseo/*` stays at 0.21.1, the daemon minimum in `paseo-plugin.json`.
- `bunfig.toml` freezes the lockfile. To change a dependency, set `frozenLockfile = false`, run `bun install`, set it back and commit both files. Never edit `bun.lock` by hand.
- A lockfile mismatch on a clean checkout means your Bun differs from `.bun-version`.
- Never use `bunx` or `npx` for build and test tools. They fetch unpinned code.

### Client bundle budget

`client/bundle.test.ts` fails if the client bundle exceeds 441,200 bytes raw / 96,600 gzipped. The daemon builds one file with no splitting, so every client downloads and parses all of it on load. Raise the budget only with a measured reason, and update the test, this line and `AGENTS.md` together.

## Releasing

1. Set the version in `package.json` and `PLUGIN_VERSION` in `server/providers/codex.ts`. Paseo cannot import `package.json` in the server bundle, so a test compares the two.
2. Move the [CHANGELOG](../CHANGELOG.md) `[Unreleased]` entries under `## [X.Y.Z] - YYYY-MM-DD`, with the Paseo minimum in its Compatibility notes.
3. Update the current release in [SECURITY.md](../SECURITY.md) and the install command in `README.md` and `SECURITY.md`.
4. Run `bun run verify`, commit and tag `vX.Y.Z`.
5. Run `bun run release:check`, which compares the tag, `package.json`, `SECURITY.md`, `CHANGELOG.md` and `paseo-plugin.json`. Then push.

Never change a published version. Fix a bad release with a new patch. To roll back, reinstall the previous tag: `paseo plugin install git:maci0/paseo-subscriptions --ref v<previous>`. The older release reads the newer one's `data/` unless the changelog says otherwise.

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
| `CODEX_SQLITE_HOME` | `~/.codex` (unless `config.toml` sets `sqlite_home`, then that value applies and this is ignored) | Codex thread-database folder shared with added accounts; managed homes point there; blank means unset, precedence: env > `config.toml` `sqlite_home` > `~/.codex` |
| `GROK_HOME` | `~/.grok` | Main Grok home |
| `GROK_AUTH_PATH` | `$GROK_HOME/auth.json` | Main Grok login file (main login only) |
| `CURSOR_CONFIG_DIR` | `$XDG_CONFIG_HOME/cursor`, else `~/.cursor` | Former Cursor settings folder; kept off limits for account folders and cleanup |
| `XDG_CONFIG_HOME` | `~/.config` | Kept off limits for account folders and cleanup |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Main Pi agent directory (`~` expands to home) |
| `PI_CODING_AGENT_SESSION_DIR` | unset | Pi sessions dir from provider `env`/daemon env; a custom one refuses the Pi handover (Pi owns those sessions) |
| `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_PROFILE`, `AWS_CONFIG_FILE` | unset | Bedrock host login only: prefilled region/profile for added accounts (never startup) |
| `FUZZ_SEED`, `FUZZ_ITERATIONS` | `0x5eed`, per-harness default | Dev/test only: fuzz replay; must be decimal digits (blank, hex, or negative fails fast) |
| `SOURCE_DATE_EPOCH` | unset (timestamp omitted) | Dev/test only: reproducible SBOM timestamp (seconds); blank means unset, other non-decimal/negative values fail fast |
| `ZEROSUB_REAL_PS` | unset | Dev/test only: real-`ps` integration test; any non-blank value enables it |
| `PI_COMMAND`, `PI_ACP_PI_COMMAND` | `pi` | Pi binary when `config.json` sets no command; precedence `PI_COMMAND` > `PI_ACP_PI_COMMAND` (legacy; ignored with a one-time warning when both are set and differ) > `pi`; blank means unset for each |
| `ZEROSUB_LAUNCHER_DIR` | `~/.claude-config` | Claude launcher/home parent (`launcherDir()`); when set, `paseoBin()` returns null and scripts are written only there, never to `$PASEO_HOME/paseo-subscriptions/bin` |
| `ZEROSUB_PI_DIR` | `~/.pi-config` | Pi launcher/home parent |
| `PASEO_CLI` | `paseo` | Migration script only: CLI for the plugin preflight; set-but-blank fails fast instead of silently using `paseo` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` | unset | Claude CLI-login auth override: sessions on the CLI login use it; added accounts blank all three; the Accounts screen warns when any is set |
| `CODEX_ACCESS_TOKEN` | unset | Codex CLI-login auth override: agents on the CLI login use it instead of a ChatGPT sign-in; added accounts blank it; the Accounts screen warns when set |
| `GROK_AUTH_PROVIDER_COMMAND`, `GROK_OIDC_ISSUER`, `GROK_OIDC_CLIENT_ID`, `GROK_OIDC_AUDIENCE`, `GROK_OIDC_SCOPES` | unset | Grok CLI-login sign-in (the command, or the issuer/client pair, with audience/scopes): applies to the CLI login only; added Grok accounts blank the whole set; the Accounts screen warns when a sign-in is set |
| `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` | unset | Antigravity CLI-login only: `1`/`true` (case-insensitive, trimmed) forces file-backed token storage; any other value means unset. Added accounts already use file-backed sign-in |

Provider sessions also inherit the daemon environment (`HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy`, `NO_PROXY`/`no_proxy`, `PATH`, `HOME`, and each provider's own auth variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `CURSOR_API_KEY`). Added accounts blank the overriding auth variables listed per adapter (`server/providers/families.ts`) so the daemon login cannot leak into them. No secret is read only from a plugin-specific variable: API keys for added accounts are entered in the UI and stored owner-only in the account home (`azure.json`, `bedrock.json`, Claude/Pi settings), never in `config.json` or the registry.

Verify configuration: `paseo plugin logs paseo-subscriptions` shows the startup line (`data`, `launcher`, `pi` paths and every plugin setting: `autoSwitch`, `paidApiFallback`, `shareMcpSignIns`, `autoContinue`, `moveAgentsOnDefaultChange`, `balanceNewAgents`, `routingStrategy`, `autoRedeem`, `useCredits`, `forkOtherProvider`, `claudeForkDestination`, `codexSameConversation`, `failoverRetries`, `modelFallback`/`forkOpenCodeModel`/`forkOpenCodeThinking` as `set`/`unset`, `showComposerPill`, `keepComposerPill`). `continuePrompt` is not printed (free text). Provider commands come from `$PASEO_HOME/config.json` `agents.providers.<id>.command` (array); an invalid command is logged and ignored in favor of the PATH name.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).
