# Development

[All guides](../README.md#guides)

## Prerequisites

- [Bun](https://bun.sh) 1.5.0 (`.bun-version`) and Node 22.20.0 (`.nvmrc`, run `nvm install && nvm use`). The versions must match exactly, or `bun run guard:toolchain` fails. `.tool-versions`, `packageManager`, `engines` and `@types/node` repeat them, and `scripts/toolchain-pins.test.ts` keeps them equal.
- `sqlite3` for the Antigravity copy tests, which skip silently without it. CI requires it.
- A Paseo daemon 0.23.0 or newer and a client 0.20.2 or newer, only to run the plugin live.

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
bun run verify       # everything CI runs except `guard:history` and the online `bun audit`

paseo plugin install "$(pwd)"             # run the working copy
paseo plugin reload paseo-subscriptions
paseo plugin logs paseo-subscriptions
```

- `verify` runs the toolchain guard, `.context` guard, install preflight, lint, format check, typecheck, mobile audit and tests, and builds the SBOM. Run it before you open a pull request.
- `test:one` skips the `.context` guard and the preflight. If it reports `no license found`, the install is out of date. Run `bun run preflight`.
- Tests run with `TZ=UTC` and `LC_ALL=C.UTF-8`, as in CI. A test that needs another zone sets it.
- `ZEROSUB_REAL_PS=1` enables the test that reads the real process list.
- `guard:context` rejects tracked or staged paths under `.context/`. `guard:history` rejects them in any commit since `origin/main`, or since a base given after `--`. For a push to `main`, CI gives the previous `main`. Keep scratch files in `.context/` or `.scratch/`, which Git ignores.
- `audit:mobile` rejects DOM and HTML in `client/`.

CI runs `bun run verify` and `guard:history`, then generates the SBOM again as its own step and fails on any `bun audit` advisory. `SOURCE_DATE_EPOCH` defaults to `0` in both, so the same source gives the same SBOM bytes.

### Dependencies

Direct dependencies and `overrides` are pinned exactly in `package.json`, with sha512 integrity in `bun.lock`. Only `esbuild` may run an install script (`trustedDependencies`). `scripts/package.test.ts` enforces both.

- Two overrides are security fixes: `glob` 14.0.9 (GHSA-c6wh-w8c3-cv3g), and 7.8.6 in place of `semver@7.8.5` (GHSA-rfgr-cjwv-66j6). The second doesn't affect packages that use 6.x.
- `@getpaseo/*` stays at 0.21.1 for SDK builds. The runtime API requires the daemon minimum in `paseo-plugin.json`.
- `bunfig.toml` keeps the lockfile from changing. To change a dependency, set `frozenLockfile = false`, run `bun install`, set it back and commit both files. Never edit `bun.lock` by hand.
- A lockfile mismatch on a clean checkout means your Bun differs from `.bun-version`.
- Never use `bunx` or `npx` for build and test tools. They fetch unpinned code.

### Client bundle budget

Every client downloads and parses the whole client bundle when it loads, because it is a single file. `client/bundle.test.ts` fails if it exceeds 457,000 bytes raw / 106,000 gzipped. Raise the budget only with a measured reason, and change the test, this line and `AGENTS.md` together.

## Releasing

1. Set the version in `package.json` and `PLUGIN_VERSION` in `server/providers/codex.ts`. Paseo cannot import `package.json` in the server bundle, so a test compares the two.
2. Move the [CHANGELOG](../CHANGELOG.md) `[Unreleased]` entries under `## [X.Y.Z] - YYYY-MM-DD`, with the Paseo minimum in its Compatibility notes.
3. Update the current release in [SECURITY.md](../SECURITY.md) and the install command in `README.md` and `SECURITY.md`.
4. Run `bun run verify`, commit and tag `vX.Y.Z`.
5. Run `bun run release:check`, which compares the tag, `package.json`, `SECURITY.md`, `CHANGELOG.md` and `paseo-plugin.json`. Then push.

Never change a published version. Fix a bad release with a new patch release. To roll back, run `paseo plugin install git:maci0/paseo-subscriptions --ref v<previous>`. An older release can read newer `data/` unless the changelog says otherwise.

## Code layout

- `index.client.tsx` registers the React Native UI. Under `client/`, `accounts/` has the dashboard and sign-in forms, `composer/` the account controls and `settings/` the preferences. Commands, timeline rows, shared controls and the store are in `client/` itself.
- `index.server.ts` registers the RPC handlers. In `server/`, `server/service.ts` coordinates `providers/` (CLI and cloud adapters), `routing/` (account selection, failover and continuations), `storage/` (registry, account homes and launchers), `usage/` (readings and budgets) and `runtime/` (processes and proxies).
- `shared/` defines RPC contracts, view models, preferences and formatting.
- Tests sit beside their modules. Server suites that cross features are in `server/integration/` and share fixtures from `server/testing/`.

## Runtime configuration

The plugin has no config file of its own.

- A Paseo provider's `env` in `$PASEO_HOME/config.json` is laid over the daemon's environment for that provider's sessions and CLI calls.
- Plugin settings (`shared/preferences.ts`, checked with zod) override the built-in defaults.
- The daemon's environment variables below override the default paths in `server/storage/paths.ts`.

Daemon environment variables the plugin reads:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PASEO_HOME` | `~/.paseo` | Daemon home. The registry is under `paseo-subscriptions/data/` |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Main Claude login home |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` | unset (follows `CLAUDE_CONFIG_DIR`) | Main Claude credential store. Set but empty means `~/.claude` |
| `CODEX_HOME` | `~/.codex` | Main Codex home |
| `CODEX_SQLITE_HOME` | `~/.codex` | Folder of the Codex thread database, which added accounts share. Managed homes point to it. A `sqlite_home` in `config.toml` applies instead of this. Blank means unset |
| `GROK_HOME` | `~/.grok` | Main Grok home |
| `GROK_AUTH_PATH` | `$GROK_HOME/auth.json` | Main Grok login file (main login only) |
| `CURSOR_CONFIG_DIR` | `$XDG_CONFIG_HOME/cursor`, else `~/.cursor` | Cursor's former settings folder. Never used as an account folder or cleaned up |
| `XDG_CONFIG_HOME` | `~/.config` | Never used as an account folder or cleaned up |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Main Pi agent directory (`~` expands to home) |
| `PI_CODING_AGENT_SESSION_DIR` | unset | Pi sessions folder, from the provider's `env` or the daemon. When set, added accounts use it instead of the CLI login's |
| `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_PROFILE`, `AWS_CONFIG_FILE` | unset | Bedrock form only: the region it starts with (`AWS_PROFILE` and `AWS_CONFIG_FILE` say where to look). Never read at startup |
| `FUZZ_SEED`, `FUZZ_ITERATIONS` | `0x5eed`, and a default per fuzz test | Development and tests only: repeats a fuzz run. Decimal digits only. A blank, hex or negative value is refused |
| `SOURCE_DATE_EPOCH` | unset (timestamp omitted) | Development and tests only: the SBOM's timestamp in seconds, for a reproducible file. Blank means unset. Any other value that isn't a decimal number, or is negative, is refused |
| `ZEROSUB_REAL_PS` | unset | Development and tests only: any value that isn't blank turns on the integration test with the real `ps` |
| `PI_COMMAND`, `PI_ACP_PI_COMMAND` | `pi` | Pi binary when `config.json` sets no command. `PI_COMMAND` comes first, then `PI_ACP_PI_COMMAND`, which is the old name. If both are set and differ, the old one is ignored with a single warning. Blank means unset for each |
| `ZEROSUB_LAUNCHER_DIR` | `~/.claude-config` | Folder for Claude terminal scripts and homes (`launcherDir()`). When set, `paseoBin()` returns null and scripts are written only there, never to `$PASEO_HOME/paseo-subscriptions/bin` |
| `ZEROSUB_PI_DIR` | `~/.pi-config` | Folder for Pi terminal scripts and homes |
| `PASEO_CLI` | `paseo` | Migration script only: the CLI that checks the installed plugins. Set but blank is refused |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE`, `ANTHROPIC_FEDERATION_RULE_ID` | unset | These override the Claude CLI login: its sessions use them. Added accounts blank them all. The Accounts screen warns when one is set |
| `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_USE_ANTHROPIC_AWS`, `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD`, `CLAUDE_CODE_USE_MANTLE` | unset | These choose Claude's cloud provider. Sessions on the CLI login follow them. Added accounts blank them, and a Bedrock or Vertex account sets its own |
| `CODEX_ACCESS_TOKEN` | unset | Overrides the Codex CLI login: its agents use this instead of a ChatGPT sign-in. Added accounts blank it. A Codex provider with it in `env` stays on that login. The Accounts screen warns when it is set |
| `GROK_AUTH_PROVIDER_COMMAND`, `GROK_OIDC_ISSUER`, `GROK_OIDC_CLIENT_ID`, `GROK_OIDC_AUDIENCE`, `GROK_OIDC_SCOPES` | unset | A sign-in for the Grok CLI login: the command, or the issuer and client ID, with audience and scopes. It applies only to the CLI login. Added Grok accounts blank them all. The Accounts screen warns when a sign-in is set |
| `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` | unset | Antigravity CLI login only: `1` or `true` (in any case, spaces around it ignored) stores the token in a file. Any other value means unset. Added accounts already store theirs in a file |

Provider sessions also inherit the daemon's environment: `HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy`, `NO_PROXY`/`no_proxy`, `PATH`, `HOME`, and each provider's own sign-in variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY` and `CURSOR_API_KEY`. Added accounts blank the variables that would override their sign-in (listed per provider in `server/providers/families.ts`), so the daemon's login can't reach them, except a Codex workload identity (`OPENAI_FEDERATION_RULE_ID`), which applies to every Codex agent. No secret is read only from a variable of the plugin's own. You enter an added account's API key in the app, and the plugin stores it in the account home, readable only by the owner (`azure.json`, `bedrock.json`, Claude and Pi settings), never in `config.json` or the registry.

To check the configuration, run `paseo plugin logs paseo-subscriptions`. The startup line shows the `data`, `launcher` and `pi` paths and these plugin settings: `autoSwitch`, `paidApiFallback`, `shareMcpSignIns`, `autoContinue`, `moveAgentsOnDefaultChange`, `balanceNewAgents`, `routingStrategy`, `autoRedeem`, `useCredits`, `forkOtherProvider`, `claudeForkDestination`, `codexSameConversation`, `failoverRetries`, `showComposerPill` and `keepComposerPill`. `modelFallback`, `forkOpenCodeModel` and `forkOpenCodeThinking` appear as `set` or `unset`. `continuePrompt` isn't printed, because it is free text, and neither are `usageAlert`, `usageAlerts` and `reminderAlerts`. Provider commands come from `agents.providers.<id>.command` (an array) in `$PASEO_HOME/config.json`. An invalid command is logged and ignored, and the plugin uses the provider's name from the PATH.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).
