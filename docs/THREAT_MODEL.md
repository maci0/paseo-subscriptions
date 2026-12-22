# Threat model

[All guides](../README.md#guides)

The plugin runs inside the Paseo daemon on one host, as the daemon's OS user. It opens no network listener. Its attack surface is what the host, Paseo clients, other plugins, provider CLIs and provider APIs can send it, plus the credentials it routes between account homes. Compromising the plugin compromises the host user.

Disclosure and supported versions: [Security policy](../SECURITY.md). Data handling: [Privacy and removal](privacy.md).

## Threats

| # | Threat | From → to | Risk | Where |
| --- | --- | --- | --- | --- |
| T1 | Any Paseo client or plugin that can call the RPCs can add accounts with its own proxy, base URL, endpoint, import path or homes folder, remove accounts, redeem banked resets and spend paid-API fallback | client or plugin → RPC | High | `shared/rpc.ts`, `index.server.ts` |
| T2 | A hostile provider CLI, or a command set in `config.json`, runs as the daemon user with the daemon's environment | plugin → CLI process | High | `server/providers/binaries.ts`, `server/runtime/run-command.ts` |
| T3 | A proxy or `http://` base URL chosen for an account receives its key or token in cleartext | plugin or CLI → proxy or endpoint | High | `server/service.ts`, `server/storage/homes.ts`, `server/runtime/proxy.ts` |
| T4 | Conversation history and tool results reach another account or provider on switch, fork and continuation | account → account or provider | High | `server/routing/continuations.ts`, `server/routing/handoff.ts` |
| T5 | An imported or relocated folder is trusted as an account home: its settings, hooks and sessions become the account's | filesystem → plugin | Medium | `server/service.ts` (`importAccount`), `server/storage/placement.ts` |
| T6 | Keys and tokens in an agent's environment are readable by any process of the same user | plugin → agent process | Medium | `server/providers/adapter.ts`, [API accounts](api-accounts.md) |
| T7 | Shared symlinked folders let one account's settings, sessions or skills affect every account | account ↔ account | Medium | [How it works](architecture.md#account-homes), [Limitations](limitations.md) |
| T8 | Provider CLI output and API replies are untrusted: usage, identity, limits and sign-in URLs are parsed and acted on | provider → plugin | Medium | `server/providers/`, `server/usage/readings.ts` |
| T9 | Editing the registry or a home redirects homes, proxies or defaults | local user → files | Medium | `server/storage/state.ts`, `server/usage/api-usage.ts` |
| T10 | Repeated RPC, usage or sign-in work exhausts the daemon | client → plugin → CLI | Medium | `server/service.ts` |
| T11 | Logs record labels, paths and errors, and there is no audit trail beyond them | plugin → daemon log | Low | `server/storage/redact.ts`, `server/service.ts` (`logLine`) |
| T12 | A torn or hand-edited registry loses accounts | local write → files | Low | `server/storage/state.ts`, `server/storage/json-file.ts` |

## System shape

```text
Paseo client ──RPC, hooks──▶ Paseo daemon ──▶ plugin server (index.server.ts)
                                                 │ spawns with the account's environment
                                                 ▼
                             provider CLIs and host tools
                                                 │ HTTPS, direct or through the account's proxy
                                                 ▼
                             provider APIs and user-configured endpoints

plugin server ──files──▶ $PASEO_HOME/paseo-subscriptions/{data,bin}
                    └──▶ CLI homes (~/.claude, ~/.codex, ~/.grok, ~/.pi/agent, ~/.aws), macOS Keychain
```

## Entry points

- **RPCs:** `subscriptions.*`, defined in `shared/rpc.ts`, `shared/planning.ts` and `server/rpc-move.ts` and handled in `index.server.ts`.
- **Hooks:** agent open, create, turn, archive and close (`index.server.ts`).
- **Usage source:** read-only, global scope only.
- **Agent metadata:** `subscriptions.account` at creation. See [Plugin contracts](contracts.md).
- **Settings:** plugin preferences (`shared/preferences.ts`).
- **Timer:** 30-second upkeep (`UPKEEP_MS` in `server/service.ts`).
- **Scripts run by the operator:** `migrate`, `restore:drill`, `routing:settings`. None are reachable by RPC. `restore:drill` copies the data directory, secrets included, to a temporary folder and deletes it unless given `--keep`.

## Untrusted inputs

- **RPC inputs.** Every input is `z.strictObject` with length bounds, so undeclared fields such as `home` or `signedIn` are refused before a handler runs.
- **Daemon environment and `config.json`.** Provider commands and `env` choose which binary runs and with what. Invalid commands fall back to `PATH`. Environment names must be plain shell identifiers because launchers source them (`rememberProviderEnvs`, `writeLaunchEnv`). The variables read are listed in [Runtime configuration](development.md#runtime-configuration).
- **Account homes and CLI homes.** Files the plugin owns are validated with zod. Files a CLI owns are read defensively.
- **CLI output.** Capped at 1 MiB, with ANSI sequences stripped and personal data removed from stderr. Sign-in URLs must be HTTPS on the provider's hosts (`allowedUrl`).
- **HTTP replies.** Capped at 1 MiB. Billing dates, prices, currency codes and plan names are range and format checked (`server/providers/billing.ts`). Implausible reset and expiry times are rejected.
- **Transcripts.** Model and tool text in a handoff is quoted so it cannot close a prompt block or start a new speaker line (`indentQuoted`, `indentBody`, `fieldLine` in `server/routing/handoff.ts`, `agentSpeaker` in `server/providers/turn-prompt.ts`).

## Trust boundaries

1. **Paseo client → plugin.** Paseo authenticates callers. The plugin adds no caller check, so anyone who can invoke `subscriptions.*` administers every account (T1).
2. **Other plugins → plugin.** They can pin and move agents. Eligibility, quota ceilings, model exclusions and the switch guard (4 completed moves per agent in 10 minutes) still apply. `allowLimited` lifts provider limits only.
3. **Plugin → CLI process.** Arguments are arrays, never shell strings, except a Windows `.cmd` `paseo` CLI, where quotes, `%` and newlines are refused first (`server/routing/reopen.ts`). A child inherits the daemon environment plus the account's patch. Added accounts blank the variables that would override their sign-in.
4. **Plugin → network.** Requests go to HTTPS targets, directly or through the account's proxy. The proxy sees host names, and the content of anything the CLI sends to an `http://` base URL. Billing reads send an account's own token only to `chatgpt.com`, `grok.com` and `api2.cursor.sh` (`BILLING_HOSTS`).
5. **Account ↔ account.** Homes isolate sign-ins. Folders symlinked to the CLI home, the optional shared Claude sessions folder and optional MCP sign-in sharing cross that isolation by design (T7).
6. **Package → runtime.** Paseo installs from a git ref. The package is unsigned. Dependencies are pinned exactly with sha512 integrity.
7. **Plugin → `sandbox-run` providers.** Sandboxed profiles use the sandbox sign-in and cannot reach host account homes. Workspace Sandbox enforces that, not this plugin.

## Assets

| Asset | Where | If compromised |
| --- | --- | --- |
| Subscription credentials | CLI stores, one per home (`.credentials.json`, `auth.json`, Keychain) | Account takeover and billed usage |
| API keys (Anthropic, OpenAI, Azure, Bedrock, Antigravity gateway, Pi) | `0600` files in account homes, and session environments | Direct spend on the owner's billing |
| Registry and snapshots | `$PASEO_HOME/paseo-subscriptions/data/` | Names, emails, plans and assignments; edits redirect routing |
| Conversation history | Agent timelines, session files | Disclosure across accounts and providers |
| Provider quota and banked resets | Provider accounts | Burned quota, paid spend |

Keys enter through RPC forms, CLI sign-in or imported folders. They leave only to the endpoint configured for their account, that account's proxy and agent process environments. The registry keeps a truncated SHA-256 digest and the app receives the last four characters.

## Controls

| Threat | Control | Where |
| --- | --- | --- |
| T2 | No shell, 30 s default timeout, SIGTERM then SIGKILL for the process group, output cap, sign-in URL allowlist | `server/runtime/run-command.ts` |
| T3 | HTTPS-only fetches with redirects refused. `http://` base URLs refused where the key would cross an untrusted or inherited proxy, and proxy or key changes refused while the current settings are unreadable. Base URLs refuse `..`, `%2e`, `?` and `#`. Proxies refuse spaces and control characters | `server/runtime/proxy.ts` (`cappedFetch`), `server/storage/proxy-env.ts` (`normalizeProxy`), `server/storage/homes.ts` (`normalizeBaseUrl`, `clearTextProviders`) |
| T4 | Switching and continuing need a user action or an enabled setting. Paid fallback is off by default. Switches leave a timeline row. Handoff text is quoted and length-capped | `server/routing/handoff.ts` |
| T5 | Imports refuse Bedrock homes, folders sharing the CLI login, and paths that resolve through a symlink into a held account, a CLI home or the plugin's own data | `server/storage/placement.ts` (`canonical`), `server/providers/claude.ts` (`claudeCliCredentialConflict`) |
| T5, T9 | Deletion and sign-out stay away from CLI homes and symlinked homes | `server/storage/paths.ts` (`isOwnHome`, `reachesCliHome`) |
| T8 | A sign-out counts only when a second check 10 s later agrees. Parsers are fuzzed with seeded mutations. Identity strings are Unicode-folded, so a respelling is the same account | `server/service.ts` (`SIGN_OUT_RECHECK_MS`), `*.fuzz.test.ts` |
| T9, T12 | A damaged registry restores the newest snapshot that validates, else the one that salvages the most accounts, and the damaged file is kept. An external edit is reloaded before the next write, and one that does not validate stops that write | `server/storage/state.ts` (`newestSnapshot`, `salvageState`, `refreshIfChangedExternally`) |
| T10 | Usage spacing per provider, one move per agent, 15 s routing deadline with CLI-login fallback, deadlines on fetches and timeline reads, duplicate hook deliveries ignored | `server/service.ts`, `index.server.ts` |
| T11 | Emails, home user names, credential-shaped values, proxy passwords and terminal controls are removed from log lines and errors. Key and proxy changes log a last-4 hint or a masked proxy | `server/storage/redact.ts`, `shared/text.ts` |
| T12 | Atomic `0600` writes with fsync. Tiered snapshots (last 5 writes, 12 hours, 7 days). The previous copy of a secret file is kept and restored if the live one is corrupt. Removed homes stay in `data/trash/` for 7 days | `server/storage/json-file.ts`, `server/storage/homes.ts` (`trashHome`) |
| Keychain | Entries are copied through `/usr/bin/security -i` stdin, never argv | `server/providers/claude.ts` |

## Known gaps

1. RPC callers are not authorized individually (T1). The daemon's authentication is the only gate, so a shared daemon needs a trusted operator model.
2. Provider CLIs are not verified by hash or signature (T2).
3. Child processes inherit the whole daemon environment, including unrelated secrets (T2, T6).
4. RPC calls have no rate limit, and sign-in attempts and import folder walks are unbounded (T10).
5. Security-relevant changes have no audit record beyond the daemon log (T11).
6. Existing directories with loose permissions are not tightened, and home reads follow a symlink swapped in after the path check (T5, T12).

## Maintenance

Update this file when RPCs, hooks, provider binaries, secret files or proxy handling change. Describe the current code, not the review that found it.
