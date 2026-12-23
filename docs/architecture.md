# How it works

[All guides](../README.md#guides)

- [Account homes](#account-homes)
- [Session routing](#session-routing)
- [Plugin integrations](#plugin-integrations)
- [Session recovery](#session-recovery)
- [CLI sign-in](#cli-sign-in)

## Account homes

Managed sign-ins start in separate credential homes under `$PASEO_HOME/paseo-subscriptions/data/homes/`. Added Claude and Pi accounts can move to the **Provider setup** folder. Imported homes can stay in place.

- Sessions receive the account folder as `CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME` for Codex, `PI_CODING_AGENT_DIR` for Pi, `GROK_HOME` and `GROK_AUTH_PATH` for Grok (Cursor's unified agent included) or `HOME` for Antigravity.
- Each home isolates logins. Claude uses a separate keychain entry (`.credentials.json` on Linux). Codex and Grok each use their own `auth.json`.
- Shared files symlink to `~/.claude`, `~/.codex` or `~/.grok`, including `skills/`, `plugins/` and `projects/` for Claude, and `config.toml`, `sessions/` and other files for Codex and Grok. Codex also shares its thread database through `CODEX_SQLITE_HOME`.
- Claude registers running sessions in per-account `sessions/` folders. The CLI and accounts sharing `~/.claude/sessions` see each other's sessions. Select **Use the default sessions folder** at creation (sign-in proxy step, API key form or AWS Bedrock form) or confirm via the card's link button later. Switching copies entries without overwriting and keeps the old folder beside the link as `sessions.bak-<time>`. Switching back creates an empty folder. Adding a signed-in folder preserves its contents.
- Claude generates `settings.json` by layering `settings.account.json` over `~/.claude/settings.json`. The account overlay stores Claude Code changes (for example `/model`) and the proxy, set at creation or with the card's globe button.
- Claude seeds each account's identity file (`.claude.json`) from yours and syncs MCP servers.

## Session routing

The `addHook("agent.open.before")` hook sets these variables on create, resume, refresh and import. Live moves use daemon session reload.

After the plugin (re)starts, Paseo also calls the hook with `reason: "refresh"` to ask where each running session would open. It keeps a session with a running turn or background work, then calls again when it reopens it. The first answer leaves the recorded account unchanged, so limits still count against the account in use.

- Moves never interrupt turns, even those ending at a limit. Reload cancels remaining background shells and monitors. The 30-second check and idle moves off limited accounts wait for background work. Limit failover and requested moves proceed because jobs like dev servers can run for hours. Recheck the agent immediately before reload. Automatic moves also require a minute without user activity to protect new messages. Only one move runs per agent at a time.
- Failed failover reloads (for example slow session closure or no Paseo response within a minute) retry up to the configured failover-retry count (default three) at 15-, 30- and 60-second intervals while Paseo closes the old session. The timeline reports the final result. Follow-ups wait for the new account. Turns ending during reload count against the old account until its session closes.
- Every 30 seconds, move open agents from unusable accounts (limited, signed out, disabled or removed) to their routed accounts. This catches usage limits and moves awaiting turns that never ran. Even after routing changes (automatic switching off, limit cleared or move lost on restart), agents on usable accounts move only on request or at session start. The button shows pending moves. Failed moves get one timeline note, no retry for 30 minutes and take effect at next session start.

Custom providers launched through `sandbox-run` (Workspace Sandbox's `<provider>-sandbox` profiles) use the sandbox sign-in and have no account button. The sandbox cannot access the host account home.

Paseo Subscriptions checks sign-in every 30 minutes and after suspected sign-out ("Not logged in", 401 or "OAuth session expired and could not be refreshed"). Processes sharing a home share its token. Concurrent renewal can mimic sign-out, so marking a previously signed-in account signed out requires confirmation 10 seconds later.

## Plugin integrations

Plugins and scripts can pin an agent with `subscriptions.agents.account` like the account button, or keep it pinned beyond a provider limit with `allowLimited: true`. See [Plugin contracts](contracts.md#the-subscriptionsagentsaccount-rpc).

Plugins stopping sessions below 100% (for example 95% weekly) can move them to a named account with room before Paseo Subscriptions detects the limit. See [Plugin contracts](contracts.md#the-subscriptionsagentsmove_before_limit-rpc) for `subscriptions.agents.move_before_limit`.

## Session recovery

Unrouted sessions run and count on the CLI login after routing failures or timeouts over 15 seconds, when opened with the plugin off or when the host lacks an available CLI (for example Antigravity on macOS with a Linux registry).

- The button shows the pending move. It runs at the next session start or when the 30-second check finds the CLI login unusable.
- Existing ChatGPT history stays on the pinned account, so threads return there. New threads and first-open hand-offs pin to the CLI login and write history there. This fallback during reload counts as a failed plugin-initiated move.
- Paseo Subscriptions forgets session accounts on agent close and, at startup, for agents closed during downtime. Agents closed and reopened during downtime show the earlier account until their next session opens.
- Neither that startup check nor pruning (every 6 hours) lists archived agents: both list open agents and look up recorded others by ID. Pruning asks about at most 200 a pass, stops at the first Paseo can't answer, and skips for a day an agent Paseo still has. The startup check asks about unanswered agents last and keeps their records after three upkeeps. Records go only once Paseo says the agent is gone.

Paseo waits up to 30 seconds for plugins. Move and reset buttons answer within about 20 seconds and let unfinished work continue; the usage refresh answers within 15 seconds. Timelines record completed switches. Account cards show limits refilled by completed resets.

## CLI sign-in

Sign-in runs the official CLIs:

- Claude: `claude auth login`.
- Codex: `codex app-server`'s account API.
- Grok: `grok login --oauth`, or `grok login --device-auth` for the code.

Paseo Subscriptions delegates OAuth to the CLIs and never copies provider sign-ins between accounts. It can optionally copy MCP OAuth sign-ins. See [Share MCP sign-ins between Claude accounts](accounts.md#share-mcp-sign-ins-between-claude-accounts-optional).
