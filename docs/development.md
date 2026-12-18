# Development

[All guides](../README.md#guides)

## Prerequisites

- [Bun](https://bun.sh) 1.4.5 (see `.bun-version`; `bun install` needs it, `packageManager` pins it for Corepack users)
- Node 22.20.0 for `tsc`/`vitest` tooling (see `.nvmrc`; `nvm install && nvm use` reads it, same pin as `.tool-versions` and `@types/node`). No native build tools, services, or system headers, `bun` + `node` only. Two test suites additionally shell out when their host tool exists and skip silently without it (so a green run on a bare machine proves less than CI): `sqlite3` (Antigravity copy tests in `server/providers/antigravity.test.ts` / `server/integration/failover.test.ts`; Debian/Ubuntu: `sqlite3`) and real `ps` (`server/runtime/home-processes.test.ts`, opt-in via `ZEROSUB_REAL_PS=1`). Install `sqlite3` to exercise the copy path locally; CI's ubuntu image already carries it.
- Paseo 0.21.1+ daemon and 0.20.2+ clients, only to run the plugin live (`paseo plugin install`). Tests and typecheck need no Paseo install.

Preflight (from repo root, no install needed): `bun run guard:toolchain` (asserts `bun`/`node` on PATH match `.bun-version`/`.nvmrc` exactly, as CI does) or `bun --version && node --version` must print `1.4.5` / `v22.20.0`; `bun install --frozen-lockfile` fails with a lockfile-mismatch message if Bun differs, fix the version, do not edit `bun.lock` by hand. The pin is exact, not a floor: a Node patch bump (e.g. 22.20.0 → 22.23.4) fails the guard by design, so run `nvm install && nvm use` before `bun run verify` (a bare `nvm use` fails until the pinned patch is installed). After install, `bun run preflight` (`scripts/preflight.mjs`, also the first step of `bun run test`) fails in under a second when `node_modules` is missing or stale against `package.json`/`bun.lock`, naming `bun install --frozen-lockfile`, without it a stale tree surfaces only as minutes-later SBOM/CLI test failures (`no license found for …`). Tests pin `TZ=UTC` / `LC_ALL=C.UTF-8` (CI values) in `vitest.config.mts` + `vitest.global-setup.ts`, so host timezone/locale cannot change results; a test needing another zone sets it explicitly.

## Build and test

```bash
git clone https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile
paseo plugin install "$(pwd)"   # run the working copy (needs a Paseo daemon; skip for tests)

bun run lint           # Biome linter (recommended preset plus explicit-any, secret, and hook-factory gates)
bun run format         # Biome formatter (write); `bun run format:check` verifies without writing
bun run check          # lint + format check + typecheck, as CI runs them (fast subset of verify)
bun run test           # .context guard + install preflight first, then vitest run (all tests)
bun run test:one -- server/usage/readings.test.ts   # single file; add -t 'name' for one test
bun run test:watch -- server/usage/readings.test.ts  # watch mode (vitest; Ctrl-C to exit)
bun run typecheck      # client and server bundles, separately
bun run verify         # toolchain guard + guards + preflight + lint + format check + typecheck + audit:mobile + full tests + SBOM generation (exactly CI, minus the online audit gate), in order
bun run audit:mobile   # no DOM/HTML in client code
bun run sbom -- --out sbom.cdx.json  # CycloneDX inventory from bun.lock (offline, no extra dependency); reproducible with SOURCE_DATE_EPOCH
bun audit                  # advisory check (online); see CI allowlist note below
paseo plugin reload paseo-subscriptions
paseo plugin logs paseo-subscriptions
```

Toolchain is pinned in `packageManager`/`engines` (`package.json`) and `.tool-versions`: Bun 1.4.5, Node 22.20.0 (for `@types/node`). `bun.lock` is honored, not drifted: `bunfig.toml` sets `frozenLockfile = true`, so even a bare `bun install` fails closed on drift (CI also passes `--frozen-lockfile`). To regenerate after a deliberate dependency change, flip that line to `false`, run `bun install`, flip it back, and commit both files.

Notes:

- Dependencies are exact-pinned in `package.json` (direct and `overrides`) with
  sha512 integrity in `bun.lock`; install scripts are allowlisted to `esbuild`
  only (`trustedDependencies`). `scripts/package.test.ts` fails if a pin floats
  or the allowlist widens. CI fails on any `bun audit` advisory. Overrides pin
  `glob` 14.0.9 for React Native (GHSA-c6wh-w8c3-cv3g) and replace only
  `semver@7.8.5` with 7.8.6 (GHSA-rfgr-cjwv-66j6), preserving 6.x consumers.
  `@getpaseo/*` stays at 0.21.1 (the daemon minimum in
  `paseo-plugin.json`); typescript/vitest/react majors are migration work.
- `bun run test` runs `guard:context` and the install preflight (`scripts/preflight.mjs`) first, then the full suite. For a single file use `bun run test:one -- path/to/file.test.ts` (add `-t 'test name'` for one case). `test:one` skips both guards on purpose for a fast loop; run `bun run test` before pushing. If `test:one` fails with `no license found` (SBOM/CLI suites), your install is stale — run `bun install --frozen-lockfile`, or `bun run preflight` to name the drift directly.
- `bun run verify` mirrors the CI checks exactly (toolchain guard, guards, preflight, lint, format check, typecheck, mobile audit, tests, SBOM generation into `sbom.cdx.json`, removed again on success), so a green local run matches CI except the online advisory `bun audit` gate (run `bun audit` manually; it needs network). `bun run guard:toolchain` alone re-checks the pins without the suite. Run `bun run format` to fix format failures; `bun run check` covers lint + format + typecheck for a faster subset.
- If `bun install --frozen-lockfile` fails with a lockfile mismatch, your Bun version differs from `.bun-version` (1.4.5) — upgrade/downgrade Bun rather than editing `bun.lock` by hand. If `bun install` fails with "lockfile is frozen", the manifest drifted from `bun.lock`: either the change is deliberate (flip `frozenLockfile` in `bunfig.toml` to `false`, `bun install`, flip back, commit both) or the Bun version mismatch above applies. Regenerate only via `bun install` after a deliberate dependency change. Never use `bunx`/`npx` for build/test tools — they fetch unpinned code from the network; use the locked local binaries via `bun run`.
- `scripts/cli.test.ts` and `scripts/guard-context.test.ts` spawn real `git`/`bun` subprocesses and are slow under the full parallel suite by design; run them singly with `test:one` when iterating on them.

`bun run guard:context` runs first in `bun run test` and rejects tracked or staged paths under `.context/`. `bun run guard:history` rejects such paths in any commit since `origin/main`. Keep local scratch out of the repository. The guard works everywhere without local hooks.

Client bundle budget: `client/bundle.test.ts` fails if the daemon's cjs client bundle exceeds 441,200 bytes raw / 96,600 gzipped (measured 441,193 / 96,543 after merging Cursor into Grok; 441,044 / 96,466 after read renewals; 440,634 / 96,366 at 2026-12-18 after usage alerts and the burn-rate forecast; 439,609 / 95,570 at 2026-12-18 after the removal-blocker list and Antigravity gateway form; strict RPC inputs measured 417,679 raw for `z.strictObject` in `shared/rpc.ts`, `shared/planning.ts` and `server/rpc-move.ts`, numerics formatting 89,652 gzipped on its own branch, union measured 418,202 / 89,931; was 417,384 / 89,610 merging the focus-ring accessibility pass with the shared `MONO` token, was 416,832 / 89,413 after focus-ring and keyboard-handling accessibility changes, was 414,950 / 89,600 at 2026-12-13 after refresh-error/save-feedback features minus dedup trims, was 407,285 / 87,663 at 2.22.0, and 395,395 / 84,879 at 2.21.0; earlier measures are recorded in the budget comment there). The daemon builds one file with no splitting, so that bundle is what every client downloads and parses on load. Raise the budget only with a measured reason.

CI (`.github/workflows/ci.yml`) runs `bun run verify` plus SBOM generation (with `SOURCE_DATE_EPOCH=0`, so the SBOM is reproducible) and the `bun audit` advisory gate on every push and pull request; all are blocking. `bun run verify` reproduces every step locally except `bun audit` (online), which stays a manual/CI-only check; like CI it pins `TZ=UTC`/`LC_ALL=C.UTF-8` for the mobile audit and tests and defaults `SOURCE_DATE_EPOCH` to `0` for its SBOM step (an explicit `SOURCE_DATE_EPOCH` still wins), so a local SBOM matches CI bytes for the same source.

## Releasing

Scripts read `package.json`. Paseo cannot import it in the server bundle, so the handshake test checks the embedded version. To release, bump `package.json` and `PLUGIN_VERSION` in `server/providers/codex.ts`, move the [CHANGELOG](../CHANGELOG.md) `[Unreleased]` entries under a new `## [X.Y.Z] - YYYY-MM-DD` heading, update the current-release line in [SECURITY.md](../SECURITY.md), then run `bun run release:check`, `bun run check`, and `bun run test`. Tag the result `vX.Y.Z` (for example `git tag v2.22.0`); the tag, `package.json`, SECURITY.md, CHANGELOG.md, and `paseo-plugin.json`'s Paseo floor (pinned in the release's Compatibility notes) must all agree or `release:check` fails. Never republish or mutate an already-published version; a bad release is fixed by a new patch, not by editing the tag. A rollback is reinstalling the previous tag (`paseo plugin install git:maci0/paseo-subscriptions --ref v<prev>`) - persisted `data/` from the newer release is read by the older one unless a changelog entry says otherwise (see Compatibility notes).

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
| `PI_CODING_AGENT_SESSION_DIR` | — | Pi sessions dir from provider `env`/daemon env; a custom one refuses the Pi handover (Pi owns those sessions) |
| `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_PROFILE`, `AWS_CONFIG_FILE` | — | Bedrock host login only: prefilled region/profile for added accounts (never startup) |
| `FUZZ_SEED`, `FUZZ_ITERATIONS` | `0x5eed`, per-harness default | Dev/test only: fuzz replay; must be decimal digits (blank, hex, or negative fails fast) |
| `SOURCE_DATE_EPOCH` | unset (timestamp omitted) | Dev/test only: reproducible SBOM timestamp (seconds); blank means unset, other non-decimal/negative values fail fast |
| `ZEROSUB_REAL_PS` | unset | Dev/test only: real-`ps` integration test; any non-blank value enables it |
| `PI_COMMAND`, `PI_ACP_PI_COMMAND` | `pi` | Pi binary when `config.json` sets no command; precedence `PI_COMMAND` > `PI_ACP_PI_COMMAND` (legacy; ignored with a one-time warning when both are set and differ) > `pi`; blank means unset for each |
| `ZEROSUB_LAUNCHER_DIR` | `~/.claude-config` | Claude launcher/home parent (`launcherDir()`); when set, `paseoBin()` returns null and scripts are written only there, never to `$PASEO_HOME/paseo-subscriptions/bin` |
| `ZEROSUB_PI_DIR` | `~/.pi-config` | Pi launcher/home parent |
| `PASEO_CLI` | `paseo` | Migration script only: CLI for the plugin preflight; set-but-blank fails fast instead of silently using `paseo` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` | — | Claude CLI-login auth override: sessions on the CLI login use it; added accounts blank all three; the Accounts screen warns when any is set |
| `CODEX_ACCESS_TOKEN` | — | Codex CLI-login auth override: agents on the CLI login use it instead of a ChatGPT sign-in; added accounts blank it; the Accounts screen warns when set |
| `GROK_AUTH_PROVIDER_COMMAND`, `GROK_OIDC_ISSUER`, `GROK_OIDC_CLIENT_ID`, `GROK_OIDC_AUDIENCE`, `GROK_OIDC_SCOPES` | — | Grok CLI-login sign-in (the command, or the issuer/client pair, with audience/scopes): applies to the CLI login only; added Grok accounts blank the whole set; the Accounts screen warns when a sign-in is set |
| `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` | unset | Antigravity CLI-login only: `1`/`true` (case-insensitive, trimmed) forces file-backed token storage; any other value means unset. Added accounts already use file-backed sign-in |

Provider sessions also inherit the daemon environment (`HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy`, `NO_PROXY`/`no_proxy`, `PATH`, `HOME`, and each provider's own auth variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `CURSOR_API_KEY`). Added accounts blank the overriding auth variables listed per adapter (`server/providers/families.ts`) so the daemon login cannot leak into them. No secret is read only from a plugin-specific variable: API keys for added accounts are entered in the UI and stored owner-only in the account home (`azure.json`, `bedrock.json`, Claude/Pi settings), never in `config.json` or the registry.

Verify configuration: `paseo plugin logs paseo-subscriptions` shows the startup line (`data`, `launcher`, `pi` paths and every plugin setting: `autoSwitch`, `paidApiFallback`, `shareMcpSignIns`, `autoContinue`, `moveAgentsOnDefaultChange`, `balanceNewAgents`, `routingStrategy`, `autoRedeem`, `useCredits`, `forkOtherProvider`, `claudeForkDestination`, `codexSameConversation`, `failoverRetries`, `modelFallback`/`forkOpenCodeModel`/`forkOpenCodeThinking` as `set`/`unset`, `showComposerPill`, `keepComposerPill`). `continuePrompt` is not printed (free text). Provider commands come from `$PASEO_HOME/config.json` `agents.providers.<id>.command` (array); an invalid command is logged and ignored in favor of the PATH name.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).
