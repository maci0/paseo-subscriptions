# Threat model

[All guides](../README.md#guides)

Last reviewed: 2026-12-13, against release 2.22.0 (`package.json`) at `259b28c` (prior review `fddf913` @ `09a7d40`, release 2.21.0). Owner and review cadence: none recorded; do not invent one here. Disclosure and supported versions: [`SECURITY.md`](../SECURITY.md). Privacy mapping: [`privacy.md`](privacy.md). Point vulnerabilities belong to sec-review; this document owns the surface view.

This plugin runs inside the Paseo daemon on one host, with the daemon's privileges, as one OS user. It opens no network listener of its own. Its surface is the trust the host, Paseo clients, other plugins, provider CLIs and provider APIs place in it, and the credentials it routes between separate account homes. A compromise of this plugin is a compromise of the host user.

## Risk-ranked summary

| # | Threat | Boundary | Risk | Evidence |
| --- | --- | --- | --- | --- |
| T1 | Any Paseo client or plugin that can call RPCs can add accounts with attacker-chosen proxy, base URL, endpoint, import path and homes folder, and redeem banked resets or spend paid-API fallback | client/plugin → plugin RPC | High | `shared/rpc.ts`, `index.server.ts:152-258` |
| T2 | A hostile or compromised provider CLI, or a path entry in `config.json`, executes as the daemon user | plugin → provider CLI process | High | `server/providers/binaries.ts`, `server/runtime/run-command.ts:16` |
| T3 | A proxy or plain-`http://` base URL chosen for an account receives that account's key or token in cleartext | plugin/CLI → proxy/endpoint | High | `server/providers/pi.ts`, `server/service.ts` (`clearTextProviders` checks) |
| T4 | Conversation history and tool results cross accounts and providers on switch, fork and continuation | account A → account B / provider | High | `docs/architecture.md`, `server/routing/continuations.ts`, `server/routing/handoff.ts` |
| T5 | An imported or relocated folder is treated as a trusted account home; its files become the account's settings, hooks and sessions | filesystem → plugin | Medium | `server/service.ts` (`importAccount`), `server/storage/paths.ts` (`isOwnHome`, `reachesCliHome`) |
| T6 | Session environment handed to agents carries API keys and tokens readable by any local process of the agent's user | plugin → agent process env | Medium | `docs/api-accounts.md`, `server/providers/adapter.ts` (`spawnEnv`) |
| T7 | Shared symlinked folders let one account's files affect every account (settings, sessions, skills, config) | account ↔ account | Medium | `docs/architecture.md`, `docs/limitations.md` |
| T8 | Provider CLIs and APIs are untrusted input: usage, identity, limits and login URLs are parsed and acted on | provider → plugin | Medium | `server/providers/claude.ts`, `codex.ts`, `grok.ts`, `cursor.ts`, `pi.ts`, `antigravity.ts` |
| T9 | Registry or home tampering redirects homes, proxies or defaults; a damaged registry is auto-restored from snapshots | local user → registry files | Medium | `server/storage/state.ts` (`StateStore.load`, `snapshotsToKeep`), `server/storage/paths.ts` |
| T10 | Unbounded or repeated RPC/usage/login work exhausts the daemon; login processes pile up | client → plugin → CLI | Medium | `server/service.ts` (30 s upkeep `UPKEEP_MS`), per-family `usageSpacingMs` |
| T11 | Daemon, plugin and CLI logs record account labels, paths and errors; no dedicated audit trail for security events | plugin → logs | Low | `server/service.ts` (`console.log`/`describe`) |
| T12 | State/backup integrity: hand-edited or torn `state.json` is salvaged from valid entries or restored; `state.json.bad-<time>` copies pruned to newest 5 | local write → registry files | Low | `server/storage/state.ts` (`keepAside`, `salvageState`, `snapshotsToKeep`); snapshots pruned to ≤24 files (`state.ts`), `.bad-` copies `0600`, outside snapshot tiers, newest 5 kept. Usage stores (`api-usage.json`, `usage.json`) keep last-5 snapshots (`server/usage/api-usage.ts`, `readings.ts`). Removed managed homes move to `data/trash/` for 7 days (`server/storage/homes.ts` `trashHome`), best-effort before deletion. |

Highest-value catch this pass: [`SECURITY.md`](../SECURITY.md) claimed all parsed sign-in URLs are host-allowlisted, but Cursor/Antigravity still match anchored regexes over raw text (`firstUrl`, `server/runtime/run-command.ts`); corrected to name both mechanisms. Earlier catch (reporting contradiction) fixed in `fddf913`. [`privacy.md`](privacy.md)/[`api-accounts.md`](api-accounts.md) not contradicted by code this pass (see Mitigations). Re-verify each pass.

## System shape

Single-host Paseo plugin. No network listener, HTTP server, webhook, or queue is opened by this code (only tests bind `127.0.0.1:0`). Paseo daemon owns transport, client authn, agent sessions, and provider process launch; this plugin contributes RPC handlers, hooks, a usage source, settings, and client UI inside that daemon.

```
Paseo client ──RPC/hooks──▶ Paseo daemon ──▶ plugin server (index.server.ts)
                                                  │ spawns (account env)
                                                  ▼
                              provider CLIs (claude/codex/grok/cursor-agent/pi/aws/gcloud/security/ps/sqlite3/paseo-reload)
                                                  │ https (direct or per-account proxy CONNECT)
                                                  ▼
                              Anthropic/OpenAI/Azure/Bedrock/xAI/Cursor/Google endpoints
Plugin server ──fs──▶ $PASEO_HOME/paseo-subscriptions/{data/state.json,data/backups,data/homes/<id>/,bin/}
                    └─▶ CLI homes (~/.claude, ~/.codex, ~/.grok, ~/.cursor, ~/.pi/agent, ~/.aws) + OS Keychain (macOS)
Client UI (index.client.tsx) ──ZeroSub store──▶ daemon; submissions validated by zod schemas in shared/rpc.ts, shared/model.ts
```

## Attack surface inventory

### Entry points

No network listener, webhook, message consumer or scheduled external job exists in this codebase. `listen`/`createServer` appear only in tests. Entry is entirely through the host Paseo plugin API and the local filesystem.

| Entry point | File reference |
| --- | --- |
| Plugin lifecycle, migration guard on load | `index.server.ts` (`contribute`, `.migrating`/ZeroSub checks) |
| Hooks: `agent.open.before`, `agent.create.before`, `agent.turn.before/after`, `agent.create.after`, `agent.archive.after`, `agent.close.after` | `index.server.ts` (`addHook`) |
| `registerUsageSource` (`subscriptions`, global scope only) | `index.server.ts` (`registerUsageSource`) |
| 35 RPC handlers (`server.handle`), schemas in `shared/rpc.ts` plus `discoverVertex`/`setPlan` in `shared/planning.ts` | `index.server.ts`, `shared/rpc.ts`, `shared/planning.ts` |
| Plugin settings (`registerSettings`, `preferences`) | `index.server.ts`, `shared/preferences.ts` |
| Agent creation metadata `subscriptions.account`; other plugins pin/move agents via `subscriptions.agents.account`, `subscriptions.agents.move_before_limit` | `docs/contracts.md`, `shared/rpc.ts` (`setAgentAccount`, `moveBeforeLimit`) |
| Client UI (React Native) calling the RPCs above; composer, dashboard, settings | `index.client.tsx`, `client/` |
| CLI migration script (`bun run migrate`, `--resume`/`--json`/`--help`/`--version`) | `scripts/migrate.ts` |
| Release-consistency check (`bun run release:check`, `--help`/`--version`; read-only) | `scripts/release-check.mjs` (compares `package.json`, `SECURITY.md`, `CHANGELOG.md`, `v<version>` tag) |
| 30 s upkeep timer; per-family usage spacing; Claude login poll interval | `server/service.ts` (`UPKEEP_MS`, `setInterval`); `server/providers/adapter.ts` (`usageSpacingMs`), `claude.ts` (`ClaudeLogin` poll) |

### Inputs from outside the trust boundary

- RPC inputs (all `shared/rpc.ts`): model (≤200), labels (≤40), keys (≤4096), proxy/base URL/endpoint (≤2048), paths (≤1024), login code, prices. Zod-validated by `defineRpc`; no per-caller authorization in this plugin — see T1.
- Daemon environment: `PASEO_HOME`, `HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `CURSOR_CONFIG_DIR`, `XDG_CONFIG_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR` (Pi provider env), `GROK_AUTH_PATH`, `ZEROSUB_LAUNCHER_DIR`, `ZEROSUB_PI_DIR`, `USER`, `PI_COMMAND`/`PI_ACP_PI_COMMAND`, Bedrock host `AWS_REGION`/`AWS_DEFAULT_REGION`/`AWS_PROFILE`/`AWS_CONFIG_FILE`, Grok sign-in overrides (`GROK_AUTH_PROVIDER_COMMAND`, `GROK_OIDC_*`), proxy variables (`server/storage/paths.ts`, `server/runtime/proxy.ts`, `server/providers/bedrock.ts`, `server/providers/grok.ts`). providerEnv overlays Paseo's per-provider `env` from `config.json` (`server/providers/provider-env.ts`, `adapter.ts` `spawnEnv`).
- `$PASEO_HOME/config.json`: `agents.providers.<id>.command` (array) and provider `env` select which binary runs (`server/providers/binaries.ts` `providerCommand`, `server/providers/families.ts`). Read with a 60 s cache; unreadable config falls back to `PATH` names (`claude`, `codex`, `agy`, `PI_COMMAND`/`PI_ACP_PI_COMMAND`). Invalid command shapes warn and fall back.
- Account-home and main-home files: `.credentials.json`/Keychain, `auth.json`, `settings.json` (+ `env`, `apiKeyHelper`), `config.toml`, `bedrock.json`, `azure.json`, Pi `zerosub.json`/`models.json`, session JSONL. Parsed with Zod where the plugin owns the schema (`server/storage/state.ts`, `shared/model.ts`); CLI-owned files are read defensively, not validated as trusted.
- Provider CLI stdout/stderr and app-server JSON-RPC (`codex app-server`, `server/providers/codex.ts`): identity, usage windows, limit/sign-out detection, login URLs and codes (`firstUrl`/`urlFromOutput`/`allowedUrl`, `server/runtime/run-command.ts`). Login URLs are host-allowlisted on the parsed URL (Claude/Codex/Grok via `urlFromOutput`/`allowedUrl`; Cursor/Antigravity still via anchored-regex `firstUrl`). Output capped at 1 MiB, ANSI stripped (`run-command.ts`).
- Provider and user-configured HTTP responses: Anthropic usage/reset (`server/providers/claude.ts`), Azure model list with the account key (`server/providers/azure.ts`), egress trace to Anthropic `/cdn-cgi/trace` (`claude.ts`, `pi.ts`), Vertex `gcloud` model discovery (`server/usage/planning.ts` `vertexModels`, project/region regex-validated in `shared/planning.ts`), Bedrock `aws sts get-caller-identity` (`server/providers/bedrock.ts`). All plugin-originated requests go through `proxiedFetch`, HTTPS targets only (`server/runtime/proxy.ts`).
- Agent timelines and session files read for handoff, continuation and token counting (`server/routing/handoff.ts`, `server/routing/continuations.ts`, paged at 500 entries).

### Surface added by dependencies and deployment

- Provider CLIs run as subprocesses with account env: Claude, Codex (`app-server`), Pi, Grok, Cursor (`cursor-agent`), Antigravity (`agy acp`), `aws`, `gcloud`, `secret-tool` (Linux Antigravity, `antigravity.ts`), `/usr/bin/security`, `/bin/ps` (`home-processes.ts`). See `binaries.ts`, `run-command.ts`. Two more: `sqlite3` (Antigravity copy via `VACUUM INTO`, temp path only, `antigravity.ts:194`) and `paseo` CLI fallback in `Reopener` (app bundle/`PATH`, `execFile`, no shell except quoted Windows `.cmd` via `ComSpec`, `server/routing/reopen.ts`).
- Browser-capture shim `$BROWSER` script written under `data/bin/` (mode `0700`) so login URLs can be shown on any device (`server/providers/binaries.ts` `browserCaptureScript`).
- Shell launchers and terminal scripts per account; Claude/Pi homes may live outside `data/` (`~/.claude-config`, `~/.pi-config`, or a chosen folder) (`server/storage/launchers.ts`, `server/storage/paths.ts`).
- Optional per-account HTTP(S) proxy (CONNECT tunnel, Basic proxy auth) and a main-proxy writer for Pi (`server/runtime/proxy.ts`, `server/runtime/main-proxy.ts`).
- macOS Keychain entries per Claude home, copied via absolute-path `/usr/bin/security -i` stdin (kept out of the process list; oversized entries delay the move) (`docs/limitations.md`, `server/providers/claude.ts`).
- CI (`.github/workflows/ci.yml`): `contents: read` only, installs frozen lockfile, runs Biome lint/format, typecheck, `bun run test` (which runs the `.context` guard first). `release:check` is NOT in CI; it is a manual pre-release gate (`SECURITY.md` Supported versions). SBOM generator (`scripts/sbom.mjs`) emits CycloneDX from `bun.lock` with no network. Guard script (`scripts/guard-context.mjs`) runs in `bun run test`.

## Trust boundaries and data flow

1. **User/Paseo client → plugin.** All RPCs in `shared/rpc.ts` are the boundary. This plugin adds no authentication or authorization of its own; it relies entirely on Paseo's caller authentication. The plugin host's identity is the daemon user. Any caller able to invoke `subscriptions.*` RPCs can mutate accounts, keys, proxies, imports and homes folders (T1). The usage source is read-only and global-scope only (`index.server.ts` `registerUsageSource`).
2. **Other plugins → plugin.** `subscriptions.agents.account` / `move_before_limit` and creation metadata let any plugin pin or move agents (`allowLimited` only for Claude/Pi, `shared/rpc.ts`). Guards: eligibility, quota ceilings, `SwitchGuard` (4 completed moves per agent per 10 min, `server/routing/switch-guard.ts`), busy-turn/background-work refusals. There is no per-plugin authorization here; Paseo's plugin isolation is the control.
3. **Plugin → provider CLI process (privilege transition).** `spawn`/`run` execute configured binary with patch over daemon env (`spawnEnv`, `adapter.ts`; `run`, `run-command.ts`). No shell string from RPC input; args are arrays. Binary trusted once chosen from `config.json`/`PATH` (T2). Timeouts (30 s default), SIGTERM→SIGKILL, 1 MiB cap bound hung/flooding CLI. One exception: Windows `.cmd`/`.bat` `paseo` CLI goes through `cmd.exe` (`Reopener`, `server/routing/reopen.ts`); quote/`%`/newline refused in agent id, CLI path, Paseo home before quoting (`c968095`).
4. **Plugin → provider API / user proxy / custom endpoint.** Outbound HTTPS, optionally through the account's CONNECT proxy (`server/runtime/proxy.ts` `proxiedFetch`). `no_proxy` handling strips/keeps entries per family rules. Plain-`http://` base URLs are refused where the key would cross an untrusted or inherited proxy (`server/service.ts` proxy/key gates; `server/providers/pi.ts` `clearTextProviders`); `http://` proxies are allowed for proxying HTTPS targets, and the proxy sees CONNECT metadata and, for `http://` targets, cleartext.
5. **Account ↔ account (tenant-like).** Each managed home isolates logins (`auth.json`, `.credentials.json`/Keychain, Pi models, `azure.json`, `bedrock.json`). Shared symlinks to the CLI home (`skills/`, `plugins/`, `projects/`, `sessions/`, `config.toml`, Codex thread DB via `CODEX_SQLITE_HOME`) deliberately cross per-account isolation (T7, `docs/architecture.md`). The optional shared Claude sessions folder makes accounts share session visibility. `reachesCliHome`/`isOwnHome` (`server/storage/paths.ts`) keep deletion and sign-out away from CLI homes and symlinked homes.
6. **Build/install → runtime.** Installed via `paseo plugin install git:...` (`README.md`); the migration guard refuses to load over an unmigrated ZeroSub install or a `.migrating` marker (`index.server.ts`). Migration (`scripts/migrate.ts`) refuses to merge, refuses symlinked destinations, pins the registry inode with a hard link, and restores on failure. Code signing of the plugin package: none in this repo; integrity rests on the git ref and Paseo's install path. Dependencies are pinned (`bun.lock`, `package.json` overrides); SBOM (`scripts/sbom.mjs`) derives from the lockfile.
7. **Secrets → code.** Credentials enter via RPC forms and CLI sign-ins (delegated OAuth; the plugin never performs provider OAuth itself, `docs/architecture.md`). They live in CLI stores first; plugin-owned secret files (`azure.json`, `bedrock.json`, Pi account files) are written `0600` in `0700` homes (`server/storage/json-file.ts` `writeTextAtomic`). Keys are passed to sessions through the process environment (T6) — a documented exposure, not a plugin bug (`docs/api-accounts.md`). Claude access token read from CLI/Keychain store only for Anthropic usage/profile/reset requests, never logged/stored (`claude.ts` `readCredentials`/`apiFetch`); refresh token read only in memory on import to detect folder sharing CLI login (`claudeCliCredentialConflict`).
8. **Plugin → `sandbox-run` custom providers.** Workspace Sandbox profiles use the sandbox sign-in and cannot access host account homes (`docs/architecture.md`). This is Paseo/Workspace Sandbox's boundary, not enforced here.

### Secrets flow

Enter: RPC key forms (`shared/rpc.ts` key fields, ≤4096), CLI login flows, imported folders. Live: CLI credential stores + `0700`/`0600` plugin files (below). Leave: to the provider endpoint the account is configured for, to the account's proxy for CONNECT/plain-`http://`, and into agent process environments. Leave the host only there. Rotation: user replaces the key via the card's key button (empty keeps the current key, `docs/api-accounts.md`); subscription tokens rotate inside the CLIs. The registry stores only a truncated SHA-256 digest of API keys for duplicate detection (`server/service.ts` `keyDigest`, 16 hex chars) and the app receives only the last four characters (`server/providers/azure.ts` `azureKeyHint`, `bedrock.ts`, `pi.ts`). Proxy passwords masked for display (`proxy.ts` `maskProxy`), masked value refused on save; passwords in error text masked before log/UI (`maskProxyInText` in `service.ts` `describe`, client `messageOf`).

## Assets and impact

| Asset | Where | Impact if compromised |
| --- | --- | --- |
| Provider subscription credentials (Claude `.credentials.json`/Keychain, Codex/Grok/Cursor `auth.json`) | CLI stores, per-account homes | Account takeover of every added subscription; billed usage; impersonation to that provider |
| API keys/tokens: Anthropic, OpenAI, Azure OpenAI (`azure.json`), AWS Bedrock keys (`bedrock.json`), Pi keys | `0600` files in `0700` homes; session env | Direct spend on the victim's cloud/API billing; Azure/Bedrock keys are the highest-value single files in the repo |
| Registry `state.json` + snapshots | `$PASEO_HOME/paseo-subscriptions/data/` (`0600`, `server/storage/state.ts` `StateStore`) | Names, emails, plans, assignments, continuation links; tampering redirects routing, homes, proxies |
| Conversation history and tool results | agent timelines, session files, handoffs | Disclosure across accounts/providers (by design on switch/fork); the blast radius is the whole agent history, not metadata |
| Host compute and provider quota | daemon process, provider accounts | Quota burn, paid-API spend, banked-reset theft (`redeemReset`) |
| Availability of routing | daemon | Wrong-account runs, stuck moves, silently unrouted sessions on the CLI login (`docs/architecture.md`) |

## Threats per boundary (STRIDE, selected)

- **Client/plugin → RPC (spoofing, elevation, tampering).** No in-plugin caller check: any authenticated Paseo caller or plugin becomes a full account administrator — add/import accounts, set arbitrary proxy/base URL/import path/homes dir, remove accounts, redeem resets, run Vertex discovery (`discoverVertex` → `gcloud`, project/region regex-validated, `shared/planning.ts`) (T1). `detectBedrockRegion` runs host `aws` region lookup on form open only, never at startup (`docs/api-accounts.md`).
- **Plugin → CLI (tampering, elevation).** A replaced `PATH` binary, wrapper command in `config.json`, or compromised CLI inherits the daemon user's rights and the account's credentials (T2). CLI stdout is parsed for URLs, usage and limits; a hostile CLI can lie about limits and trigger failover, resets or sign-out marking (mitigated in part: sign-out needs a confirming re-check after 10 s, `docs/architecture.md`; login URLs host-allowlisted for Claude/Codex/Grok, anchored-regex for Cursor/Antigravity, `server/runtime/run-command.ts`). Whole daemon env (incl. unrelated secrets, `PASEO_HOME`, proxy creds) reaches children via `spawnEnv` (`server/providers/adapter.ts`); provider `env` config values likewise. `ps -E`/`/proc` read of other processes' env (`server/runtime/home-processes.ts`) is itself sensitive — output only matched against home paths, never logged by design. Per-family overriding-auth vars blanked per account; no allowlist scrub for other families.
- **Plugin → network (information disclosure, tampering).** Proxy sees target hostnames always and cleartext for `http://` targets; a MITM proxy position reads keys sent to plain-`http://` endpoints (T3). Custom base URLs/endpoints are user-configured by design; a key is never silently sent to a new endpoint on edit (`docs/providers.md`, `server/service.ts`).
- **Account ↔ account (information disclosure, tampering).** Shared `~/.claude/settings.json` (`apiKeyHelper`, API-key `env`), Grok `[auth]` command/SSO, shared sessions/skills/plugins, and copied MCP sign-ins cross isolation by design (T7, `docs/limitations.md`). History copied on switch reaches the destination account's provider (T4).
- **Filesystem (tampering, elevation).** Hand-edited or damaged `state.json` is restored from the newest snapshot (or salvaged valid entries if none validates) and the damaged file kept as `state.json.bad-<time>` (`server/storage/state.ts` `StateStore.load`/`keepAside`). Import (`server/service.ts` `importAccount`) refuses Bedrock homes and folders sharing/closely matching the CLI login (`claudeCliCredentialConflict`); other imported folders' settings/hooks are then trusted as that account's. Managed-home removal trashes to `data/trash/` (7 days, `server/storage/homes.ts` `trashHome`) before deletion; top-level symlinks are unlinked, never followed. Residual: reads follow symlinks in homes (Pi mirror, session share); atomic writes use `wx` temp + rename `0600` (`server/storage/json-file.ts` `writeTextAtomic`) but open target dirs `0700` only at creation — pre-existing permissive dirs not tightened. No O_NOFOLLOW on most home reads/writes. `state.json.bad-<time>` copies are `0600`, outside snapshot tiers, prune to newest 5 (snapshots ≤24, `snapshotsToKeep`).
- **Denial of service.** No quotas on RPC call rate beyond Paseo's; usage refreshes are spaced per family (20 s–60 min, `usageSpacingMs`), sign-in renewal at most every 30 min per account, output capped at 1 MiB, hook routing times out at 15 s and falls back to the default login (`index.server.ts`). Repeated login starts spawn CLI processes; `cancelLogin` bounds them per login (`shared/rpc.ts`). Timeline reads page at 500 (`server/routing/continuations.ts`).

## Mitigations mapping

| Threat | Existing control | File reference |
| --- | --- | --- |
| T1, T2 (in part) | None in this plugin. Relies on Paseo daemon/client/plugin authentication and install trust. Named gap. |
| T2 | Argv-array spawn (no shell), 30 s default timeout, SIGTERM→SIGKILL, 1 MiB output cap, ANSI strip; host-allowlist for parsed sign-in URLs (`urlFromOutput`/`allowedUrl`, https + host/subdomain + no embedded creds) | `server/runtime/run-command.ts`; `server/providers/claude.ts`, `codex.ts`, `grok.ts` (allowlisted), `cursor.ts`, `antigravity.ts` (anchored regex) |
| T3 | HTTPS-only `proxiedFetch`; proxy scheme/host validation; masked-proxy refusal; plain-`http://` key checks on add/edit/import/homes moves | `server/runtime/proxy.ts`; `server/service.ts`, `server/providers/pi.ts` |
| T3, secrets at rest | `0600` files, `0700` dirs at creation, atomic `wx` temp write-then-rename with fsync | `server/storage/json-file.ts` (`writeTextAtomic`); `server/storage/state.ts` |
| Secrets in UI/state | Masked proxy display; last-4 key hints (min-length gated); 16-hex key digest only in registry | `server/runtime/proxy.ts`; `server/service.ts` (`keyDigest`); `server/providers/azure.ts`, `bedrock.ts`, `pi.ts` |
| T4 | Explicit user action or documented opt-in (pick, pin, fork, automatic switching off by default for paid fallback); timeline rows record switches; quoted history cannot close handoff prompt blocks (`c6dde86`) | `shared/rpc.ts`; `docs/architecture.md`; `server/routing/handoff.ts` |
| T5, T9 | `isOwnHome`/`reachesCliHome` guards; Bedrock-home and CLI-sharing refusals on import; registry snapshot restore/salvage; usage-store snapshots | `server/storage/paths.ts`; `server/service.ts` (`importAccount`); `server/storage/state.ts`; `server/usage/api-usage.ts`, `readings.ts` |
| T10 | Switch guard (4/10 min/agent), usage spacing, 15 s hook deadline with default-login fallback, one move per agent; finite caps on budget/money math (`09a7d40`) | `server/routing/switch-guard.ts`; `index.server.ts`; `shared/planning.ts`, `server/usage/api-usage.ts` |
| Keychain exposure | Copy via `/usr/bin/security -i` stdin, never argv; oversized entries delay the move instead | `server/providers/claude.ts`; `docs/limitations.md` |
| T12 | Managed-home removal trashes to `data/trash/` 7 days (symlinks unlinked first), purge at startup; registry tiers last-5/12h/7d ≤24 | `server/storage/homes.ts` (`trashHome`, `removeHome`); `server/storage/state.ts` (`snapshotsToKeep` tiers) |
| Secrets in errors | Proxy passwords masked in free text before log/UI; JSON parse errors name file only, never quote content (settings hold keys) | `proxy.ts:138`, `service.ts:9149`, `client/store.ts:230`; `json-file.ts` (`parseJson`) |
| Untrusted parsers (T8/T9) | Seeded fuzz: registry salvage + provider parsers must not throw/leak on mutated/hostile input | `state.fuzz.test.ts`, `parsers.fuzz.test.ts`, `cli-parsers.fuzz.test.ts` (banked resets, Cursor/Antigravity/Grok CLI text, turn-notice detectors) |

No mitigation (ranked): caller authorization for RPCs (T1); binary integrity for provider CLIs from `config.json`/`PATH` (T2); confidentiality of keys in agent process environments (T6, documented); per-account isolation where symlinks share folders (T7, by design); audit trail beyond daemon logs for account/key/proxy changes (T11).

No/thin mitigation (hand to sec-review/authz-review; recorded here only):

1. Client→plugin authorization granularity (T1) — single point of failure: daemon gate carries every high-impact RPC. If daemon is multi-user, plugin needs per-RPC caller checks or documented single-operator assumption in deployment docs.
2. Daemon-env scrubbing for spawns (T2/T6) — allowlist per family would shrink leak.
3. Binary provenance for CLIs on `PATH`/`config.json` (T2) — no hash/signature pin.
4. `.bad-` retention + dir-mode tightening on pre-existing dirs (T12).
5. RPC rate limits/quotas + audit trail for destructive/sign-out/key RPCs (T10/T11, repudiation).

Single points of failure: Paseo daemon auth (T1); daemon `PATH`+env (T2); `state.json` integrity (T9/T12 — salvaged entries kept on partial damage by design).

Recurring classes from git history (likely to recur): drifted stored state trusted beyond its fields (`2ff0e4c` normalizes limit fields on load in `server/storage/state.ts` `StoredAccountSchema` transform — a missing/unparsable `limitedUntil` clears stale `limitKind`/`limitedAt`/`limitSource` so readings cannot trust or clear a phantom limit; same family as `931e80f`/`122539f` cleared-usage resurrection), zone-naive date/Retry-After parsing (`c18d643`: named-zone billing validation in `shared/planning.ts` `PlanSchema`, GMT date handling in `server/usage/readings.ts` `retryDelayMs`, UTC-vs-local reset-expiry day), sign-in URL trust in CLI output (`c443673` host allowlist), stale async writers resurrecting deleted readings (`38d2154`; again `bee59fd`/`931e80f`/`122539f`), silent loss of usage ledger on read errors (`0b940f5`, `d5de8ca` salvage/`__proto__` counting), handoff prompt-block escape via quoted history (`c6dde86`), money/percent overflow-NaN (`09a7d40`), quota-maximum placement gaming (`1d8f319`), proxy password in errors + Windows `cmd.exe` quoting (`c968095`), lost reset response double-spend (`5e3a8bf` idempotency-key reuse in `claude.ts`/`codex.ts`). Older classes: Keychain move correctness, credential-identity confusion, symlink/home placement, env/proxy leakage into sessions. No fixed CVE pattern in-repo.

DoS exposure: no RPC rate limit; bounded pieces are spawn output (1 MiB), spawn timeouts (30 s default; login poll), hook race (15 s), snapshot retention (≤24 registry files; last-5 usage stores), home-trash retention (7 days), usage spacing per adapter. Unbounded: login attempts spawning CLIs, import folder walks, `getState` refresh fan-out (one call refreshes due accounts), backup disk via repeated writes (`.bad-` files, T12), `/proc`+`ps` env scans every move check (30 s tick).

## Abuse cases (code-evidenced, not exercised)

- A caller with RPC access adds an account with its own proxy and an API key it supplies, then routes agents to it: all traffic metadata (and plain-`http://` bodies) pass its proxy (T1+T3, `shared/rpc.ts` `addApiAccount`/`setAccountProxy`).
- A caller redeems banked resets repeatedly or enables automatic paid-API fallback behaviour within its own settings: spend lands on the account owner's provider billing (`redeemReset`, `shared/rpc.ts`; paid fallback off by default, `README.md`).
- A hostile authenticated user's agent, once routed to a shared-sessions Claude account, sees the CLI login's sessions too (`docs/architecture.md`); shared settings (`apiKeyHelper`) redirect every account's key use (`docs/limitations.md`).
- A provider CLI that reports a false limit triggers failover and history handoff to another account/provider without further proof (`server/routing/handoff.ts`, `continuations.ts`).
- **Quota/reset gaming:** pin agent past limit (`allowLimited`, `docs/contracts.md`), redeem banked resets on demand, enable paid fallback/auto-reset preferences — intended features; abuse = burning another operator's quota/resets on shared daemon (T1 consequence).
- **Resource exhaustion:** loop `startLogin`/usage refresh/imports; each spawns CLIs or walks folders; only per-account spacing and spawn caps apply (T10).
- **Scraping:** `getState` exposes all accounts'/agents' emails, plans, assignments, usage — persona-level disclosure to any T1 caller.
- **Workflow gaming:** `setQuotaCeiling`, priorities/excluded models, `setCodexFastUntil`, hidden CLI logins all retarget routing/spend; `shareMcpSignIns` spreads MCP tokens across homes (opt-in, `server/storage/homes.ts`).
- **Client-side trust:** none found for enforcement — server re-validates via zod + rechecks agent state before moves (`docs/architecture.md`); client confirmation dialogs are UX only.

## Response readiness (notes only)

Security-relevant events (account add/remove/import, key/proxy changes, sign-out marking, registry restore, cleanup refusals) appear in daemon logs via `console.log`/`console.error` and `describe()` (`server/service.ts`, `index.server.ts`); there is no structured audit log in this plugin. Account switches leave timeline rows (`zerosub-switch`, `docs/contracts.md`). No vulnerability-report → fix path is documented in-repo beyond `SECURITY.md`.

- This file replaces "no threat model". Drift check each pass: re-enumerate attack surface with `rg` (`server.handle`, `spawn`, `fetch`, `setInterval`, env reads in `paths.ts`) and diff rows.
- `SECURITY.md`: supported versions = current release line; disclosure contact/process intentionally not invented — fill from real maintainer channel before publishing claims. Do not add cadence/owner until assigned.
- Claims checked this pass (2026-12-13 @ `259b28c`, 2.22.0, re-verified after `fddf913`): `SECURITY.md` URL-allowlist scope + Claude token uses corrected (host-allowlist covers Claude/Codex/Grok only; Cursor/Antigravity use anchored-regex `firstUrl`; mis-cited the `.bad-` retention gap corrected to T12, not T8); version via `bun run release:check`. `docs/privacy.md` and `docs/backup-restore.md` (0600/0700 snapshots, tiered retention ≤24 / last-5 usage stores, CLI-store delegation, Claude token read for usage/profile/reset, Grok/Cursor non-reads, Azure/Bedrock file locality, 7-day home trash, removal rules) — consistent with code. Nuances kept explicit: `state.json.bad-*` copies are `0600`, outside snapshot tiers, newest 5 kept; pre-existing dirs not tightened to `0700`. 35 RPCs re-verified (`index.server.ts:152-258`); no listener outside tests. Post-`fddf913` code changes (`2ff0e4c`, `c18d643`) touch no entry point, boundary or secret flow; recorded above only under Recurring classes.
- Note only (o11y-review owns logging): security-relevant events without dedicated audit — destructive RPCs, key changes, imports, sign-outs have no structured audit record beyond daemon logs/timeline rows; `console.error` lines exist (`[Paseo Subscriptions] …`).
- Note only: no in-repo path from "vulnerability reported" to "fix shipped" beyond SECURITY.md pointer; create/runbook belongs to maintainers (release flow in `docs/development.md`).

## Maintenance

Update this model when RPCs (`shared/rpc.ts`), hooks (`index.server.ts`), provider binaries, secret files, or proxy handling change. Point vulnerabilities belong to sec-review; this document only records them as threats with locations.
