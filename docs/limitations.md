# Known limitations

[All guides](../README.md#guides)

- [Claude and shared settings](#claude-and-shared-settings)
- [Grok](#grok)
- [Usage, sessions and sign-in](#usage-sessions-and-sign-in)
- [Platform support](#platform-support)

## Claude and shared settings

- MCP servers with OAuth (Linear, Notion and others) store their tokens per Claude account. Sign in once for each account, or turn on [Share MCP sign-ins between Claude accounts](accounts.md#share-mcp-sign-ins-between-claude-accounts-optional), which doesn't work on macOS.
- On macOS, a large Keychain entry delays moving a Claude home. Added accounts move from `homes/` to `~/.claude-config` or the folder you selected. The plugin copies the Keychain entry as hex through the standard input of `security -i`, so it never appears in a command line. That command takes lines of up to about 4,000 characters, which limits an entry to about 1.9 KB, and MCP sign-ins (`mcpOAuth`) can exceed that. The account keeps working in its current folder, its card explains the delay, and the plugin tries again every 30 minutes.
- Some shared settings affect every account. In `~/.claude/settings.json`, an `apiKeyHelper` or an API key in `env` makes all Claude accounts use that key instead of their subscriptions. A provider switch in `env` (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` and others) puts them all on that provider. In both cases they all count as [paid accounts](api-accounts.md), so automatic switching between them needs paid fallback. In `~/.grok/config.toml`, an `[auth]` command, customer SSO (`[grok_com_config.oidc]`) or a model's `api_key` signs in every Grok account in the same way.

## Grok

- A Grok sign-in set in the daemon's environment applies only to the CLI login. The plugin warns about it. For added accounts it clears `GROK_AUTH_PROVIDER_COMMAND` or `GROK_OIDC_ISSUER` and `GROK_OIDC_CLIENT_ID`, and the other variables that override a sign-in (`GROK_AUTH`, `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`, `GROK_AUTH_PROVIDER_ACCESS_TOKEN`, `GROK_OIDC_AUDIENCE`, `GROK_OIDC_SCOPES`, `GROK_DEPLOYMENT_KEY`, `GROK_CLI_CHAT_PROXY_BASE_URL`). An account that depends on these settings may fail to sign in or stay signed in.
- Grok conversations stay on their account, because their encrypted reasoning may be bound to it (`encrypted_content_mismatch`). Switching may become possible once a resume on a second account has been shown to work. A live switch would probably also run into Paseo's current 3-second reload timeout. See [getpaseo/paseo#8267](https://github.com/getpaseo/paseo/issues/8267).
- Grok limits affect only new agents. When a usage report shows a full week, new Grok agents go to another Grok account and running conversations stay. The plugin acts only on weekly reports it recognizes and doesn't look for limit notices in Grok's turns. See [Grok accounts](providers.md#grok-accounts).
- Cursor accounts became Grok accounts, because grok 2.0's unified binary keeps one login in `GROK_HOME`. Those without a matching login need a Grok sign-in. See [Cursor's agent is Grok](providers.md#cursors-agent-is-grok).

## Usage, sessions and sign-in

- An idle Claude account shows its last reading until it is used or refreshed. After the reset time, or at a limit, renewing the sign-in in the background can refresh the reading at most every 30 minutes, also after an early reset or a reset from another host. Claude Code and Paseo use the same endpoint and Anthropic limits its rate, so readings can lag by minutes. The card then shows the time of the reading. `$PASEO_HOME/paseo-subscriptions/data/usage.json` keeps readings across restarts.
- A Claude process can remain after a move. A rare Paseo bug leaves a second Claude Code process that Paseo doesn't track running the same session on the old account. The plugin stops only processes it started. Look for others with `pgrep -af stream-json` and stop them by hand ([getpaseo/paseo#9408](https://github.com/getpaseo/paseo/issues/9408), [#4450](https://github.com/getpaseo/paseo/issues/4450)).
- A Codex workload identity in the daemon's environment (`OPENAI_FEDERATION_RULE_ID`) applies to every Codex agent. Codex uses it before any sign-in and refuses to start when it is blank, so the plugin can't keep added accounts off it. The Accounts screen warns about it.
- Imported Codex threads (`paseo agent import`) use the CLI login, which holds standalone Codex sessions.
- Background workspace agents (`paseo workspace create --background`) are missing from the agent list that Paseo gives plugins, so they have no account button. Use `/account` in the message box. They still get an account when they open, switch when a turn reaches a limit and move when their account is removed. Changing the default, disabling an account and the 30-second check don't move them.
- ChatGPT sign-in with a device code has to be allowed in ChatGPT → Settings → Security. Sign-in with a browser on the daemon host works without it.

## Platform support

Added Antigravity accounts need Linux. Windows is untested.
