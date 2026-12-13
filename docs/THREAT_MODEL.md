# Threat model

[All guides](../README.md#guides)

Last reviewed: 2026-12-13, against release 2.21.0 (`007ae5e`). Owner and review cadence: none recorded. Disclosure: see [SECURITY.md](../SECURITY.md).

This plugin runs inside the Paseo daemon on one host, with the daemon's privileges, as one OS user. It opens no network listener of its own. Its surface is the trust the host, Paseo clients, other plugins, provider CLIs and provider APIs place in it, and the credentials it routes between separate account homes. A compromise of this plugin is a compromise of the host user.

## Risk-ranked summary

| # | Threat | Boundary | Risk | Evidence |
| --- | --- | --- | --- | --- |
| T1 | Any Paseo client or plugin that can call RPCs can add accounts with attacker-chosen proxy, base URL, endpoint, import path and homes folder, and redeem banked resets or spend paid-API fallback | client/plugin → plugin RPC | High | `shared/rpc.ts`, `index.server.ts:144-203` |
| T2 | A hostile or compromised provider CLI, or a path entry in `config.json`, executes as the daemon user | plugin → provider CLI process | High | `server/providers/binaries.ts:28`, `server/runtime/run-command.ts:16` |
| T3 | A proxy or plain-`http://` base URL chosen for an account receives that account's key or token in cleartext | plugin/CLI → proxy/endpoint | High | `server/providers/pi.ts:269-284`, `server/service.ts:6363` |
| T4 | Conversation history and tool results cross accounts and providers on switch, fork and continuation | account A → account B / provider | High | `docs/architecture.md`, `server/routing/continuations.ts`, `server/routing/handoff.ts` |
| T5 | An imported or relocated folder is treated as a trusted account home; its files become the account's settings, hooks and sessions | filesystem → plugin | Medium | `server/service.ts:6560` (`importAccount`), `server/storage/paths.ts:140-170` |
| T6 | Session environment handed to agents carries API keys and tokens readable by any local process of the agent's user | plugin → agent process env | Medium | `docs/api-accounts.md:78,138`, `server/providers/adapter.ts:224` |
| T7 | Shared symlinked folders let one account's files affect every account (settings, sessions, skills, config) | account ↔ account | Medium | `docs/architecture.md`, `docs/limitations.md` |
| T8 | Provider CLIs and APIs are untrusted input: usage, identity, limits and login URLs are parsed and acted on | provider → plugin | Medium | `server/providers/claude.ts`, `codex.ts`, `grok.ts`, `cursor.ts`, `pi.ts`, `antigravity.ts` |
| T9 | Registry or home tampering redirects homes, proxies or defaults; a damaged registry is auto-restored from snapshots | local user → registry files | Medium | `server/storage/state.ts:374-434`, `server/storage/paths.ts:158` |
| T10 | Unbounded or repeated RPC/usage/login work exhausts the daemon; login processes pile up | client → plugin → CLI | Medium | `server/service.ts:743` (30 s upkeep), per-family `usageSpacingMs` |
| T11 | Daemon, plugin and CLI logs record account labels, paths and errors; no dedicated audit trail for security events | plugin → logs | Low | `server/service.ts` (`console.log`/`describe`) |

## Attack surface inventory

### Entry points

No network listener, webhook, message consumer or scheduled external job exists in this codebase. `listen`/`createServer` appear only in tests. Entry is entirely through the host Paseo plugin API and the local filesystem.

| Entry point | File reference |
| --- | --- |
| Plugin lifecycle, migration guard on load | `index.server.ts:57-62` |
| Hooks: `agent.open.before`, `agent.create.before`, `agent.turn.before/after`, `agent.create.after`, `agent.archive.after`, `agent.close.after` | `index.server.ts:74-125` |
| `registerUsageSource` (`subscriptions`, global scope only) | `index.server.ts:132-143` |
| 35 RPC handlers (`server.handle`), schemas in `shared/rpc.ts` | `index.server.ts:126-203`, `shared/rpc.ts` |
| Plugin settings (`registerSettings`, `preferences`) | `index.server.ts:63-70`, `shared/preferences.ts` |
| Agent creation metadata `subscriptions.account`; other plugins pin/move agents via `subscriptions.agents.account`, `subscriptions.agents.move_before_limit` | `docs/contracts.md`, `shared/rpc.ts` (`setAgentAccount`, `moveBeforeLimit`) |
| Client UI (React Native) calling the RPCs above; composer, dashboard, settings | `index.client.tsx`, `client/` |
| CLI migration script (`bun run migrate`, `--resume`); reads `PASEO_CLI` | `scripts/migrate.ts:120` |
| 30 s upkeep timer; per-family usage spacing; Codex speed expiry timer | `server/service.ts:143,691,743,1293`; `server/providers/adapter.ts:101` |

### Inputs from outside the trust boundary

- RPC inputs (all `shared/rpc.ts`): model (≤200), labels (≤40), keys (≤4096), proxy/base URL/endpoint (≤2048), paths (≤1024), login code, prices. Zod-validated by `defineRpc`; no per-caller authorization in this plugin — see T1.
- Daemon environment: `PASEO_HOME`, `HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `CURSOR_CONFIG_DIR`, `XDG_CONFIG_HOME`, `PI_CODING_AGENT_DIR`, `ZEROSUB_LAUNCHER_DIR`, `ZEROSUB_PI_DIR`, proxy variables (`server/storage/paths.ts`, `server/runtime/proxy.ts:7-38`). providerEnv overlays Paseo's per-provider `env` from `config.json` (`server/providers/provider-env.ts`, `adapter.ts:224`).
- `$PASEO_HOME/config.json`: `agents.providers.<id>.command` (array) and provider `env` select which binary runs (`server/providers/binaries.ts:28`, `server/providers/families.ts`). Read with a 60 s cache; unreadable config falls back to `PATH` names (`claude`, `codex`, `agy`, `PI_COMMAND`/`PI_ACP_PI_COMMAND`, `server/providers/binaries.ts:45`).
- Account-home and main-home files: `.credentials.json`/Keychain, `auth.json`, `settings.json` (+ `env`, `apiKeyHelper`), `config.toml`, `bedrock.json`, `azure.json`, Pi `zerosub.json`/`models.json`, session JSONL. Parsed with Zod where the plugin owns the schema (`server/storage/state.ts:237`, `shared/model.ts`); CLI-owned files are read defensively, not validated as trusted.
- Provider CLI stdout/stderr and app-server JSON-RPC (`codex app-server`, `server/providers/codex.ts:43-202`): identity, usage windows, limit/sign-out detection, login URLs and codes (`firstUrl`, `server/runtime/run-command.ts:110`). Output capped at 1 MiB, ANSI stripped (`run-command.ts:100`).
- Provider and user-configured HTTP responses: Anthropic usage (`server/providers/claude.ts:44,640-657`), Azure `GET {endpoint}/models` with the account key (`server/providers/azure.ts:241`), egress trace (`claude.ts:640`, `pi.ts:568`), Vertex `gcloud` model discovery (`server/usage/planning.ts`), Bedrock `aws sts get-caller-identity` / `list-inference-profiles` (`server/providers/bedrock.ts`). All plugin-originated requests go through `proxiedFetch`, HTTPS targets only (`server/runtime/proxy.ts:228-282`).
- Agent timelines and session files read for handoff, continuation and token counting (`server/routing/handoff.ts:405`, `continuations.ts:689-701`, paged at 500 entries).

### Surface added by dependencies and deployment

- Provider CLIs run as subprocesses with the account home's environment: Claude, Codex (`app-server`), Pi, Grok, Cursor (`cursor-agent`), Antigravity (`agy acp`), `aws`, `gcloud`, `/usr/bin/security` and `/bin/ps` (`server/runtime/home-processes.ts:38`). See `server/providers/binaries.ts`, `server/runtime/run-command.ts`.
- Browser-capture shim `$BROWSER` script written under `data/bin/` (mode `0700`) so login URLs can be shown on any device (`server/providers/binaries.ts:118-135`).
- Shell launchers and terminal scripts per account; Claude/Pi homes may live outside `data/` (`~/.claude-config`, `~/.pi-config`, or a chosen folder) (`server/storage/launchers.ts`, `server/storage/paths.ts:91-104`).
- Optional per-account HTTP(S) proxy (CONNECT tunnel, Basic proxy auth) and a main-proxy writer for Pi (`server/runtime/proxy.ts:140-226`, `server/runtime/main-proxy.ts`).
- macOS Keychain entries per Claude home, copied via `security -i` stdin (kept out of the process list; ~1.9 KB line limit) (`docs/limitations.md`, `server/providers/claude.ts:673-720`).

## Trust boundaries and data flow

1. **User/Paseo client → plugin.** All RPCs in `shared/rpc.ts` are the boundary. This plugin adds no authentication or authorization of its own; it relies entirely on Paseo's caller authentication. The plugin host's identity is the daemon user. Any caller able to invoke `subscriptions.*` RPCs can mutate accounts, keys, proxies, imports and homes folders (T1). The usage source is read-only and global-scope only (`index.server.ts:132-143`).
2. **Other plugins → plugin.** `subscriptions.agents.account` / `move_before_limit` and creation metadata let any plugin pin or move agents (`allowLimited` only for Claude/Pi, `shared/rpc.ts`). Guards: eligibility, quota ceilings, `SwitchGuard` (4 completed moves per agent per 10 min, `server/routing/switch-guard.ts`), busy-turn/background-work refusals. There is no per-plugin authorization here; Paseo's plugin isolation is the control.
3. **Plugin → provider CLI process (privilege transition).** `spawn`/`run` execute the configured binary with a patch over the daemon env (`spawnEnv`, `server/providers/adapter.ts:224`; `run`, `server/runtime/run-command.ts:16`). No shell string is built from RPC input; arguments are arrays. The binary itself is trusted once chosen from `config.json`/`PATH` (T2). Timeouts (default 30 s), SIGTERM→SIGKILL and the 1 MiB output cap bound a hung or flooding CLI (`run-command.ts:33-98`).
4. **Plugin → provider API / user proxy / custom endpoint.** Outbound HTTPS, optionally through the account's CONNECT proxy (`server/runtime/proxy.ts`). `no_proxy` handling strips entries that would bypass the proxy for Anthropic hosts (`withoutClaudeDomains`). Plain-`http://` base URLs are refused where the key would cross an untrusted or inherited proxy (`server/service.ts:6363,6624`; `server/providers/pi.ts:269-284`); `http://` proxies are allowed for proxying HTTPS targets, and the proxy sees CONNECT metadata and, for `http://` targets, cleartext.
5. **Account ↔ account (tenant-like).** Each managed home isolates logins (`auth.json`, `.credentials.json`/Keychain, Pi models, `azure.json`, `bedrock.json`). Shared symlinks to the CLI home (`skills/`, `plugins/`, `projects/`, `sessions/`, `config.toml`, Codex thread DB via `CODEX_SQLITE_HOME`) deliberately cross per-account isolation (T7, `docs/architecture.md`). The optional shared Claude sessions folder makes accounts share session visibility. `reachesCliHome`/`isOwnHome` (`server/storage/paths.ts:140-170`) keep deletion and sign-out away from CLI homes and symlinked homes.
6. **Build/install → runtime.** Installed via `paseo plugin install git:...` (`README.md`); the migration guard refuses to load over an unmigrated ZeroSub install or a `.migrating` marker (`index.server.ts:57-62`). Migration (`scripts/migrate.ts`) refuses to merge, refuses symlinked destinations, pins the registry inode with a hard link, and restores on failure. Code signing of the plugin package: none in this repo; integrity rests on the git ref and Paseo's install path.
7. **Secrets → code.** Credentials enter via RPC forms and CLI sign-ins (delegated OAuth; the plugin never performs provider OAuth itself, `docs/architecture.md`). They live in CLI stores first; plugin-owned secret files (`azure.json`, `bedrock.json`, Pi account files) are written `0600` in `0700` homes. Keys are passed to sessions through the process environment (T6) — a documented exposure, not a plugin bug (`docs/api-accounts.md:78,138`). The Claude access token is read from the CLI store only to call Anthropic usage/reset endpoints and is never logged or stored by the plugin (`server/providers/claude.ts`, `docs/privacy.md:11`); verify before relying on this — see Mitigations.
8. **Plugin → `sandbox-run` custom providers.** Workspace Sandbox profiles use the sandbox sign-in and cannot access host account homes (`docs/architecture.md:30`). This is Paseo/Workspace Sandbox's boundary, not enforced here.

### Secrets flow

Enter: RPC key forms (`shared/rpc.ts` key fields, ≤4096), CLI login flows, imported folders. Live: CLI credential stores + `0700`/`0600` plugin files (below). Leave: to the provider endpoint the account is configured for, to the account's proxy for CONNECT/plain-`http://`, and into agent process environments. Leave the host only there. Rotation: user replaces the key via the card's key button (empty keeps the current key, `docs/api-accounts.md`); subscription tokens rotate inside the CLIs. The registry stores only a truncated SHA-256 digest of API keys for duplicate detection (`server/service.ts:7341`, `keyDigest`, 16 hex chars) and the app receives only the last four characters (`azure.ts:68`, `bedrock.ts:143`, `pi.ts:184`). Proxy passwords are masked for display (`maskProxy`, `server/runtime/proxy.ts:124-140`) and a masked value is refused on save.

## Assets and impact

| Asset | Where | Impact if compromised |
| --- | --- | --- |
| Provider subscription credentials (Claude `.credentials.json`/Keychain, Codex/Grok/Cursor `auth.json`) | CLI stores, per-account homes | Account takeover of every added subscription; billed usage; impersonation to that provider |
| API keys/tokens: Anthropic, OpenAI, Azure OpenAI (`azure.json`), AWS Bedrock keys (`bedrock.json`), Pi keys | `0600` files in `0700` homes; session env | Direct spend on the victim's cloud/API billing; Azure/Bedrock keys are the highest-value single files in the repo |
| Registry `state.json` + snapshots | `$PASEO_HOME/paseo-subscriptions/data/` (`0600`, `state.ts:496`) | Names, emails, plans, assignments, continuation links; tampering redirects routing, homes, proxies |
| Conversation history and tool results | agent timelines, session files, handoffs | Disclosure across accounts/providers (by design on switch/fork); the blast radius is the whole agent history, not metadata |
| Host compute and provider quota | daemon process, provider accounts | Quota burn, paid-API spend, banked-reset theft (`redeemReset`) |
| Availability of routing | daemon | Wrong-account runs, stuck moves, silently unrouted sessions on the CLI login (`docs/architecture.md`) |

## Threats per boundary (STRIDE, selected)

- **Client/plugin → RPC (spoofing, elevation, tampering).** No in-plugin caller check: any authenticated Paseo caller or plugin becomes a full account administrator — add/import accounts, set arbitrary proxy/base URL/import path/homes dir, remove accounts, redeem resets (T1). `detectBedrockRegion` runs host `aws` region lookup (env/config/IMDSv2) on form open only, never at startup (`docs/api-accounts.md:89`).
- **Plugin → CLI (tampering, elevation).** A replaced `PATH` binary, wrapper command in `config.json`, or compromised CLI inherits the daemon user's rights and the account's credentials (T2). CLI stdout is parsed for URLs, usage and limits; a hostile CLI can lie about limits and trigger failover, resets or sign-out marking (mitigated in part: sign-out needs a confirming re-check after 10 s, `docs/architecture.md`).
- **Plugin → network (information disclosure, tampering).** Proxy sees target hostnames always and cleartext for `http://` targets; a MITM proxy position reads keys sent to plain-`http://` endpoints (T3). Custom base URLs/endpoints are user-configured by design; a key is never silently sent to a new endpoint on edit (`docs/providers.md:24`).
- **Account ↔ account (information disclosure, tampering).** Shared `~/.claude/settings.json` (`apiKeyHelper`, API-key `env`), Grok `[auth]` command/SSO, shared sessions/skills/plugins, and copied MCP sign-ins cross isolation by design (T7, `docs/limitations.md`). History copied on switch reaches the destination account's provider (T4).
- **Filesystem (tampering, elevation).** Hand-edited or damaged `state.json` is restored from the newest snapshot and the damaged file kept as `state.json.bad-<time>` (`docs/privacy.md:10`, `server/storage/state.ts`). Import (`server/service.ts:6560`) refuses Bedrock homes and folders sharing/closely matching the CLI login (`claudeCliCredentialConflict`); other imported folders' settings/hooks are then trusted as that account's.
- **Denial of service.** No quotas on RPC call rate beyond Paseo's; usage refreshes are spaced per family (20 s–1 h, `usageSpacingMs`), sign-in renewal at most every 30 min per account, output capped at 1 MiB, hook routing times out at 15 s and falls back to the default login (`index.server.ts:74-94`). Repeated login starts spawn CLI processes; `cancelLogin` bounds them per login (`shared/rpc.ts`). Timeline reads page at 500 (`server/routing/continuations.ts:689`).

## Mitigations mapping

| Threat | Existing control | File reference |
| --- | --- | --- |
| T1, T2 (in part) | None in this plugin. Relies on Paseo daemon/client/plugin authentication and install trust. Named gap. |
| T2 | Argv-array spawn (no shell), 30 s default timeout, SIGTERM→SIGKILL, 1 MiB output cap, ANSI strip | `server/runtime/run-command.ts:16-98` |
| T3 | HTTPS-only `proxiedFetch`; proxy scheme/host validation; masked-proxy refusal; `no_proxy` domain stripping; plain-`http://` key checks on add/edit/import/homes moves | `server/runtime/proxy.ts:104-282`; `server/service.ts:6363,6624` |
| T3, secrets at rest | `0600` files, `0700` dirs, atomic write-then-rename with fsync | `server/storage/json-file.ts:45-67`; `server/storage/state.ts:496` |
| Secrets in UI/state | Masked proxy display; last-4 key hints; 16-hex key digest only in registry | `server/runtime/proxy.ts:124`; `server/service.ts:7341`; `shared/model.ts:51` |
| T4 | Explicit user action or documented opt-in (pick, pin, fork, automatic switching off by default for paid fallback); timeline rows record switches | `shared/rpc.ts`; `docs/architecture.md` |
| T5, T9 | `isOwnHome`/`reachesCliHome` guards; Bedrock-home and CLI-sharing refusals on import; registry snapshots + restore | `server/storage/paths.ts:140-170`; `server/service.ts:6560`; `server/storage/state.ts:374-434` |
| T10 | Switch guard (4/10 min/agent), usage spacing, 15 s hook deadline with default-login fallback, one move per agent | `server/routing/switch-guard.ts`; `index.server.ts:74-94` |
| Keychain exposure | Copy via `security -i` stdin, never argv; oversized entries delay the move instead | `server/providers/claude.ts:673-720`; `docs/limitations.md` |

No mitigation (ranked): caller authorization for RPCs (T1); binary integrity for provider CLIs from `config.json`/`PATH` (T2); confidentiality of keys in agent process environments (T6, documented); per-account isolation where symlinks share folders (T7, by design); audit trail beyond daemon logs for account/key/proxy changes (T11).

## Abuse cases (code-evidenced, not exercised)

- A caller with RPC access adds an account with its own proxy and an API key it supplies, then routes agents to it: all traffic metadata (and plain-`http://` bodies) pass its proxy (T1+T3, `shared/rpc.ts` `addApiAccount`/`setAccountProxy`).
- A caller redeems banked resets repeatedly or enables automatic paid-API fallback behaviour within its own settings: spend lands on the account owner's provider billing (`redeemReset`, `shared/rpc.ts`; paid fallback off by default, `README.md`).
- A hostile authenticated user's agent, once routed to a shared-sessions Claude account, sees the CLI login's sessions too (`docs/architecture.md`); shared settings (`apiKeyHelper`) redirect every account's key use (`docs/limitations.md`).
- A provider CLI that reports a false limit triggers failover and history handoff to another account/provider without further proof (`server/routing/handoff.ts`, `continuations.ts`).

## Response readiness (notes only)

Security-relevant events (account add/remove/import, key/proxy changes, sign-out marking, registry restore, cleanup refusals) appear in daemon logs via `console.log`/`console.error` and `describe()` (`server/service.ts`, `index.server.ts:57-125`); there is no structured audit log in this plugin. Account switches leave timeline rows (`zerosub-switch`, `docs/contracts.md`). No vulnerability-report → fix path is documented in-repo beyond `SECURITY.md`.

## Maintenance

Update this model when RPCs (`shared/rpc.ts`), hooks (`index.server.ts`), provider binaries, secret files, or proxy handling change. Point vulnerabilities belong to sec-review; this document only records them as threats with locations.
