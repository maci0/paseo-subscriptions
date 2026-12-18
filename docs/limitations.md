# Known limitations

[All guides](../README.md#guides)

- [Claude and shared settings](#claude-and-shared-settings)
- [Grok](#grok)
- [Usage, sessions and sign-in](#usage-sessions-and-sign-in)
- [Platform support](#platform-support)

## Claude and shared settings

- **OAuth MCP servers** (Linear, Notion, …) store tokens per Claude account. Sign in once per account unless you enable [Share MCP sign-ins between Claude accounts](accounts.md#share-mcp-sign-ins-between-claude-accounts-optional) (not on macOS).
- **Large Keychain entries delay Claude home moves on macOS.** Added accounts move from `homes/` to `~/.claude-config` or the folder selected under Claude accounts. The plugin copies their Keychain entry as hex via `security -i` stdin, keeping it out of the process list. Its ~4,000-character line limit caps entries at about 1.9 KB. MCP sign-ins (`mcpOAuth`) can exceed that. The account keeps working in its current folder, and its card explains the delay. The plugin rechecks every 30 minutes and moves it once the entry fits.
- **Shared settings affect every account.** In `~/.claude/settings.json`, `apiKeyHelper` or API-key `env` makes all Claude accounts use that key instead of subscriptions. In `~/.grok/config.toml`, an `[auth]` command, customer SSO (`[grok_com_config.oidc]`) or a model's `api_key` similarly signs in every Grok account.

## Grok

- **Daemon-level Grok sign-in applies only to the CLI login.** The plugin warns when set and clears `GROK_AUTH_PROVIDER_COMMAND` or `GROK_OIDC_ISSUER` and `GROK_OIDC_CLIENT_ID` for added accounts, along with the other overriding-auth variables (`GROK_AUTH`, `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`, `GROK_AUTH_PROVIDER_ACCESS_TOKEN`, `GROK_OIDC_AUDIENCE`, `GROK_OIDC_SCOPES`, `GROK_DEPLOYMENT_KEY`, `GROK_CLI_CHAT_PROXY_BASE_URL`). Accounts that depend on these settings may fail to sign in or stay signed in.
- **Grok conversations stay on their account.** Encrypted reasoning may be account-bound (`encrypted_content_mismatch`). Switching may become possible after a second-account resume is verified. Live switches would also likely hit Paseo's current 3-second reload timeout. See [getpaseo/paseo#8267](https://github.com/getpaseo/paseo/issues/8267).
- **Grok limits steer only new agents.** A full weekly report sends new Grok agents to another Grok account; running conversations stay. Only recognized weekly reports count, and Grok turns are not watched for limit notices. See [Grok accounts](providers.md#grok-accounts).
- **Cursor accounts became Grok accounts** (grok 2.0's unified binary keeps one login in `GROK_HOME`). Unmatched ones need a Grok sign-in, and whether Paseo's `cursor` provider (`cursor-agent acp`) still starts is unverified. See [Cursor's agent is Grok](providers.md#cursors-agent-is-grok).

## Usage, sessions and sign-in

- **Idle Claude accounts show the latest reading** until used or refreshed. After the reset time or at a limit, background sign-in renewal can refresh it at most every 30 minutes, including after early resets or resets from another host. Anthropic rate-limits the endpoint shared with Claude Code and Paseo, so readings can lag by minutes. The card then gives the reading time. `$PASEO_HOME/paseo-subscriptions/data/usage.json` preserves readings across restarts.
- **A Claude process can remain after a move.** A rare Paseo bug leaves an untracked second Claude Code process running the same session on the old account. The plugin stops only processes it started. Check with `pgrep -af stream-json` and stop the extra process manually. See [getpaseo/paseo#9408](https://github.com/getpaseo/paseo/issues/9408) and [#4450](https://github.com/getpaseo/paseo/issues/4450).
- **Password-protected daemons.** If daemon reload is unavailable, the CLI fallback (`paseo agent reload`) cannot authenticate. Agents switch at their next session start, as shown in the account button and timeline.
- **Imported Codex threads** (`paseo agent import`) use the CLI login that holds standalone Codex sessions.
- **Background workspace agents** (`paseo workspace create --background`) are absent from Paseo's plugin agent list and have no account button. Use `/account` in the message box. Routing at open, turn-limit failover and account-removal moves still apply. Default changes, disabling accounts and the 30-second check do not move them.
- **ChatGPT device-code sign-in** requires ChatGPT → Settings → Security. Browser sign-in works on the daemon host.

## Platform support

Added Antigravity accounts require Linux. Windows is untested.
