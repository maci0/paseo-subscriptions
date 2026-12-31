# Threat model

[All guides](../README.md#guides)

The plugin runs inside the Paseo daemon on one host, as the daemon's OS user, and opens no network listener. Threats come from the host, Paseo clients, other plugins, provider CLIs and APIs, and from moving credentials and conversations between account homes. Whoever controls the plugin controls that OS user's account.

The [Security policy](../SECURITY.md) covers reporting and supported versions, and [Privacy and account removal](privacy.md) how data is handled.

## Threats

| # | Threat | From and to | Risk | Where |
| --- | --- | --- | --- | --- |
| T1 | Any Paseo client or plugin that can call the RPCs can add accounts with a proxy, base URL, endpoint, import path or homes folder of its choice, remove accounts, use banked resets and spend money through paid API fallback | client or plugin to RPC | High | `shared/rpc.ts`, `index.server.ts` |
| T2 | A hostile provider CLI, or a command set in `config.json`, runs as the daemon user with the daemon's environment | plugin to CLI process | High | `server/providers/binaries.ts`, `server/runtime/run-command.ts` |
| T3 | A proxy or `http://` base URL chosen for an account receives its key or token in clear text | plugin or CLI to proxy or endpoint | High | `server/service.ts`, `server/storage/homes.ts`, `server/runtime/proxy.ts` |
| T4 | Conversation history and tool results reach another account or provider on switch, fork and continuation | account to account or provider | High | `server/routing/continuations.ts`, `server/routing/handoff.ts` |
| T5 | An imported or relocated folder is trusted as an account home: its settings, hooks and sessions become the account's | filesystem to plugin | Medium | `server/service.ts` (`importAccount`), `server/storage/placement.ts` |
| T6 | Keys and tokens in an agent's environment are readable by any process of the same user | plugin to agent process | Medium | `server/providers/adapter.ts`, [API accounts](api-accounts.md) |
| T7 | Shared symlinked folders let one account's settings, sessions or skills affect every account | between accounts | Medium | [How it works](architecture.md#account-homes), [Known limitations](limitations.md) |
| T8 | Provider CLI output and API replies are untrusted: usage, identity, limits and sign-in URLs are parsed and acted on | provider to plugin | Medium | `server/providers/`, `server/usage/readings.ts` |
| T9 | Editing the registry or a home redirects homes, proxies or defaults | local user to files | Medium | `server/storage/state.ts`, `server/usage/api-usage.ts` |
| T10 | Repeated RPC, usage or sign-in work exhausts the daemon | client to plugin to CLI | Medium | `server/service.ts` |
| T11 | Logs record labels, paths and errors, and there is no other audit trail | plugin to daemon log | Low | `server/storage/redact.ts`, `server/runtime/service-log.ts` (`logLine`) |
| T12 | A half-written or hand-edited registry loses accounts | local write to files | Low | `server/storage/state.ts`, `server/storage/json-file.ts` |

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
- **Usage source:** read-only and only for the host as a whole.
- **Agent metadata:** `subscriptions.account` at creation. See [Plugin contracts](contracts.md).
- **Settings:** plugin preferences (`shared/preferences.ts`).
- **Timer:** the check that runs every 30 seconds (`UPKEEP_MS` in `server/service.ts`).
- **Scripts run by the operator:** `migrate`, `restore:drill` and `routing:settings`. No RPC can start them. `restore:drill` copies the data directory's own files and snapshots, which can hold proxy passwords and settings keys, to a temporary folder and deletes it unless given `--keep`. It leaves out account homes and Pi login backups.

## Untrusted inputs

- **RPC inputs.** Every input is a `z.strictObject` with length limits. An undeclared top-level field (`home` or `signedIn`, for example) is refused before a handler runs.
- **The daemon's environment and `config.json`.** A provider's command and `env` choose the binary and its environment. For an invalid command, the binary comes from `PATH`. Names in `env` must be plain shell identifiers, because terminal scripts read them (`rememberProviderEnvs`, `writeLaunchEnv`). See [Runtime configuration](development.md#runtime-configuration).
- **Account and CLI homes.** The plugin's own files are checked with zod. In files the CLIs own, any field can be missing or have the wrong type.
- **CLI output.** The plugin reads at most 1 MiB, strips ANSI codes and removes personal data from stderr. A sign-in URL must use HTTPS and a host of the provider (`allowedUrl`).
- **HTTP replies.** The plugin reads at most 1 MiB, checks the range and format of billing dates, prices, currency codes and plan names (`server/providers/billing.ts`), and rejects implausible reset and expiry times.
- **Transcripts.** Text from models and tools is quoted in a hand-off, so that it can't close a block of the prompt or start a speaker's line (`indentQuoted`, `indentBody`, `fieldLine` in `server/routing/handoff.ts`, `agentSpeaker` in `server/providers/turn-prompt.ts`).

## Trust boundaries

1. **Paseo client to plugin.** Paseo authenticates callers. The plugin adds no check of its own, so anyone who can call `subscriptions.*` can administer every account (T1).
2. **Other plugins to plugin.** They can pin and move agents. The account must still be usable, and quota maximums, model exclusions and the limit of 4 completed moves per agent in 10 minutes still apply. `allowLimited` lifts only provider limits.
3. **Plugin to CLI process.** Arguments are arrays, never shell strings. The exception is a Windows `.cmd` `paseo` CLI, for which the plugin refuses quotes, `%` and newlines first (`server/routing/reopen.ts`). A child process inherits the daemon's environment with the account's changes. Added accounts blank the variables that would override their sign-in, except a Codex workload identity ([limitation](limitations.md#usage-sessions-and-sign-in)).
4. **Plugin to network.** Requests go to HTTPS targets, directly or through the account's proxy, except the Bedrock form's region lookup at `http://169.254.169.254`. The proxy sees host names, and the content of anything the CLI sends to an `http://` base URL. Billing reads send an account's own token only to `chatgpt.com`, `grok.com` and `api2.cursor.sh` (`BILLING_HOSTS`).
5. **Between accounts.** Homes keep sign-ins apart. Folders that are links to the CLI home, the optional shared Claude sessions folder and optional MCP sign-in sharing are shared by design (T7).
6. **Package to runtime.** Paseo installs from a git ref. The package is unsigned. Dependencies are pinned exactly with sha512 integrity.
7. **Plugin to `sandbox-run` providers.** Sandboxed profiles use the sandbox's sign-in and can't reach the account homes on the host. Workspace Sandbox enforces that.

## Assets

| Asset | Where | If compromised |
| --- | --- | --- |
| Subscription credentials | CLI stores, one per home (`.credentials.json`, `auth.json`, Keychain) | Account takeover and billed usage |
| API keys (Anthropic, OpenAI, Azure, Bedrock, Antigravity gateway, Pi) | `0600` files in account homes, and session environments | Charges to the owner |
| Proxy passwords | `0600` files in account homes, `cli-login.json`, `cli-login-no-proxy.json`, their `.before-*` copies, `backups/claude-settings-*.json`, `backups/pi-settings-*.json`; `~/.claude/settings.json`, Pi's own `settings.json` | Use of the proxy |
| Registry and snapshots | `$PASEO_HOME/paseo-subscriptions/data/` | Names, emails, plans and assignments are disclosed, and edits redirect routing |
| Isolated browser profiles (experimental) | `$PASEO_HOME/paseo-subscriptions/data/browser-profiles/<sanitized-account-id>` (`0700`) | Web session cookies and browser logins for that account; deleted on account removal or reset, never shared across accounts or logged |
| Conversation history | Agent timelines, session files | Disclosure across accounts and providers |
| Provider quota and banked resets | Provider accounts | Used-up quota, charges |

Keys come in through the app's forms, CLI sign-ins and imported folders. They go only to the endpoint configured for their account, through that account's proxy, and into the environment of agent processes. The registry keeps a truncated SHA-256 digest, and the app receives the last four characters.

## Controls

| Threat | Control | Where |
| --- | --- | --- |
| T2 | No shell, a timeout of 30 seconds by default, SIGTERM and then SIGKILL for the process group, a limit on output, a list of allowed hosts for sign-in URLs | `server/runtime/run-command.ts` |
| T3 | Fetches use HTTPS and refuse redirects. An `http://` base URL is refused where the key would cross an untrusted or inherited proxy. Proxy and key changes are refused while the current settings can't be read (a CLI login with no proxy on record saves its proxy to `cli-login.json` instead). A base URL can't have `?`, `#` or a `%2e` that is left once `..` segments are resolved. A proxy can't have spaces or control characters | `server/runtime/proxy.ts` (`cappedFetch`), `server/storage/proxy-env.ts` (`normalizeProxy`), `server/storage/homes.ts` (`normalizeBaseUrl`, `clearTextProviders`) |
| T4 | Switching and continuing need a user action or an enabled setting. Paid fallback is off by default. Switches leave a timeline row. The text of a hand-off is quoted and limited in length | `server/routing/handoff.ts` |
| T5 | An import refuses Bedrock homes, folders that share the CLI login, and paths that lead through a symbolic link into an existing account, a CLI home or the plugin's own data | `server/storage/placement.ts` (`canonical`), `server/providers/claude.ts` (`claudeCliCredentialConflict`) |
| T5, T9 | The plugin never deletes a CLI home or a home that is a symbolic link, and never signs out a CLI home or a link to one | `server/storage/paths.ts` (`isOwnHome`, `reachesCliHome`) |
| T8 | A sign-out counts only when a second check 10 seconds later agrees. Parsers are fuzz tested with seeded mutations. Identity strings are Unicode-folded, so another spelling is the same account | `server/service.ts` (`SIGN_OUT_RECHECK_MS`), `*.fuzz.test.ts` |
| T9, T12 | A damaged registry restores the newest snapshot that validates. Without one, the plugin keeps the file's own valid records or, if it isn't JSON, those of the snapshot with the most accounts that can be saved. It keeps the damaged file. An edit from outside is loaded before the next write, and one that isn't valid stops that write | `server/storage/state.ts` (`newestSnapshot`, `salvageState`, `refreshIfChangedExternally`) |
| T10 | A minimum time between usage reads per provider, one move at a time per agent, 15 seconds for routing before the session opens on the CLI login, time limits on fetches and timeline reads, and repeated hook deliveries ignored | `server/service.ts`, `index.server.ts` |
| T11 | Emails, home user names, values that look like credentials, proxy credentials and terminal control codes are removed from log lines and errors. A key or proxy change logs only the last four characters or a masked proxy | `server/storage/redact.ts`, `shared/text.ts` |
| T12 | Atomic `0600` writes with fsync. Snapshots of the last 5 writes, 12 hours and 7 days. The previous copy of a secret file is kept, except of `.credentials.json` and `gateway.json`, and restored if the live one is corrupt. A corrupt `settings.account.json` or `zerosub.json` is refused instead, because an older copy can lack the account's proxy. Removed homes stay in `data/trash/` for 7 days | `server/storage/json-file.ts`, `server/storage/homes.ts` (`trashHome`) |
| Keychain | Entries are copied through the standard input of `/usr/bin/security -i`, never on a command line | `server/providers/claude.ts` |

## Known gaps

1. RPC callers are not authorized one by one (T1). The daemon's authentication is the only check, so everyone who can use a shared daemon must be trusted to administer it.
2. Provider CLIs are not verified by hash or signature (T2).
3. Child processes inherit the whole daemon environment, including unrelated secrets (T2, T6).
4. RPC calls have no rate limit, and nothing limits the number of sign-in attempts or the size of an imported folder (T10).
5. Changes that affect security are recorded only in the daemon log (T11).
6. The plugin doesn't tighten an existing directory with loose permissions, and reads of a home follow a symbolic link put there after the path was checked (T5, T12).

## Maintenance

Update this file when RPCs, hooks, provider binaries, secret files or proxy handling change. Describe the code as it is now.
