# How it works

[All guides](../README.md#guides)

- [Account homes](#account-homes)
- [Session routing](#session-routing)
- [Plugin integrations](#plugin-integrations)
- [Session recovery](#session-recovery)
- [CLI sign-in](#cli-sign-in)

## Account homes

Each managed sign-in starts in a credential home of its own under `$PASEO_HOME/paseo-subscriptions/data/homes/`. Added Claude and Pi accounts can move to the **Provider setup** folder. Imported homes can stay where they are.

- A session receives the account's folder as `CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME` for Codex, `PI_CODING_AGENT_DIR` for Pi, `GROK_HOME` and `GROK_AUTH_PATH` for Grok (Cursor's unified agent included) or `HOME` for Antigravity.
- Each home keeps its login apart from the others. Claude uses a separate Keychain entry (`.credentials.json` on Linux). Codex and Grok each use an `auth.json` and a file of MCP sign-ins of their own.
- Shared files are symbolic links to `~/.claude`, `~/.codex` or `~/.grok`. For Claude they include `skills/`, `plugins/` and `projects/`, and for Codex and Grok `config.toml`, `sessions/` and other files. On Linux, a Grok home gets copies of `config.toml` and Grok's other policy files instead, which the plugin updates until you change them in the home. `.zerosub-links.json` in each home lists the links the plugin made there. It changes only those, and removes them once what they point to is gone. Codex also shares its thread database through `CODEX_SQLITE_HOME`.
- Claude records running sessions in a `sessions/` folder per account. The CLI and the accounts that share `~/.claude/sessions` see each other's sessions. Select **Use the default sessions folder** when you add the account (in the sign-in's proxy step, the API key form or the AWS Bedrock form), or later with the link button on its card. Switching copies entries, overwrites none and keeps the old folder beside the link as `sessions.bak-<time>`. Switching back creates an empty folder. Adding a signed-in folder keeps what is in it.
- Claude's `settings.json` is generated: `settings.account.json` is laid over `~/.claude/settings.json`. The account's file stores changes that Claude Code makes (for example with `/model`) and the proxy, which you set when you add the account or with the globe button on its card.
- Each Claude account's identity file (`.claude.json`) starts as a copy of yours, and the plugin keeps its MCP servers in step.

## Session routing

- `addHook("agent.open.before")` sets these variables when a session is created, resumed, refreshed or imported. To move an open agent, the plugin has the daemon reload its session.
- Paseo calls the hook with `reason: "refresh"` after the plugin starts and when a plugin that runs before it changes. If the answer differs from the open session, Paseo reopens the session once its turn, background work and subagents have ended, and asks again then. The first question for an agent after the plugin starts, and any during a turn, keep the agent's recorded account, its pin and the next-agent pick, so that a limit counts against the account in use.
- A move never interrupts a turn, not even at a limit. A reload does end background shells and monitors that are still running. The 30-second check and idle moves therefore wait for background work. Switches at a limit and moves you ask for don't, because a job such as a dev server can run for hours. The plugin checks again right before the reload. The 30-second check and idle moves also wait until you have been inactive for 1 minute. An agent has one move at a time.
- When the reload for an automatic switch fails (the old session closes slowly, say, or Paseo doesn't answer within 1 minute), the plugin retries it as often as **Reload retries** says (3 by default), after 15, 30 and 60 seconds, while Paseo closes the old session. The timeline reports the final result, and the follow-up message waits for the new account. A turn that ends during the reload counts against the old account until that session is closed.
- Every 30 seconds, open agents on an account that can't be used (limited, signed out, disabled or removed) move to the account that routing gives them. This also covers limits and moves that waited for a turn that never ran. An agent on a usable account moves only when you ask, when its session starts, as an [idle move](routing.md#how-pacing-works), or off a paid fallback once a subscription has room. That stays so when routing changes: automatic switching is turned off, a limit is lifted or a restart loses a move. The button shows a move that is waiting. A failed move writes one timeline note. It is tried again after 30 minutes, or made when the session next starts.

Custom providers started through `sandbox-run` (Workspace Sandbox's `<provider>-sandbox` profiles) use the sandbox's sign-in and have no account button. The sandbox can't reach the account homes on the host.

The plugin checks sign-ins every 30 minutes and after a sign of a sign-out ("Not logged in", 401, or "OAuth session expired and could not be refreshed"). Processes that share a home share its token, and one renewing it can look like a sign-out to another. An account that was signed in is therefore marked signed out only if a second check 10 seconds later agrees.

## Plugin integrations

A plugin or script can pin an agent to an account with `subscriptions.agents.account`, as the account button does. With `allowLimited: true` the agent stays there past a provider limit. See [Plugin contracts](contracts.md#the-subscriptionsagentsaccount-rpc).

A plugin that stops sessions below 100% (at 95% of the week, for example) can move them to a named account with room before Paseo Subscriptions sees a limit. See [`subscriptions.agents.move_before_limit`](contracts.md#the-subscriptionsagentsmove_before_limit-rpc).

## Session recovery

A session runs and counts on the CLI login when routing fails or takes over 15 seconds, when it opens while the plugin is off, and when the host can't run the account's CLI (Antigravity on macOS with a registry from Linux, for example).

- The button shows the move that is waiting. It happens at the next session start, or when the 30-second check finds that the CLI login can't be used.
- Existing ChatGPT history stays on the account it is pinned to, so those threads return there. New threads, and hand-offs on their first open, are pinned to the CLI login and write their history there. If this happens during a reload, the plugin's move counts as failed.
- The plugin forgets a session's account when the agent closes and, at startup, for agents that closed while it was off. An agent that closed and reopened in that time shows the earlier account until its session next opens.
- The startup check and the cleanup every 6 hours never list archived agents. Both list open agents and look up the other recorded ones by ID. A cleanup checks at most 200, stops at the first lookup without an answer, and skips an agent that Paseo still has for a day. The startup check tries agents without an answer last, and leaves their records alone after 3 tries. A record is dropped only when Paseo confirms that the agent is gone.

Paseo waits up to 30 seconds for a plugin. The move and reset buttons answer within about 20 seconds and let unfinished work continue. A usage refresh answers within 15 seconds. The timeline records completed switches, and account cards show the limits that a completed reset refilled.

## CLI sign-in

The official CLIs sign in:

- Claude: `claude auth login`.
- Codex: the account API of `codex app-server`.
- Grok: `grok login --oauth`, or `grok login --device-auth` for a code.

Paseo Subscriptions leaves OAuth to the CLIs and never copies provider sign-ins between accounts. It can copy MCP OAuth sign-ins if you turn that on. See [Share MCP sign-ins between Claude accounts](accounts.md#share-mcp-sign-ins-between-claude-accounts-optional).
