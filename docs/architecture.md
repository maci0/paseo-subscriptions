# How it works

[All guides](../README.md#guides)

- [Account homes](#account-homes)
- [Session routing](#session-routing)
- [Plugin integrations](#plugin-integrations)
- [Session recovery](#session-recovery)
- [CLI sign-in](#cli-sign-in)

## Account homes

Each managed sign-in starts in its own credential home under `$PASEO_HOME/paseo-subscriptions/data/homes/`. Added Claude and Pi accounts can move to the folder set in **Provider setup**. Imported homes can stay where they are.

- Sessions receive the account folder as `CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME` for Codex, `PI_CODING_AGENT_DIR` for Pi, `GROK_HOME` for Grok, `XDG_CONFIG_HOME` for Cursor or `HOME` for Antigravity.
- The CLIs keep each home's login separate: Claude in its own keychain entry (`.credentials.json` on Linux), Codex, Grok and Cursor in their own `auth.json`.
- Shared files symlink to `~/.claude`, `~/.codex` or `~/.grok`, including `skills/`, `plugins/` and `projects/` for Claude, and `config.toml`, `sessions/` and other files for Codex and Grok. Codex also shares its thread database through `CODEX_SQLITE_HOME`.
- Claude's `sessions/` registers running sessions. Each account has a separate folder unless it uses `~/.claude/sessions`, where the CLI and all participating accounts can see each other's sessions. Choose **Use the default sessions folder** at creation (sign-in proxy step, API key form or AWS Bedrock form) or use the card's link button later and confirm. Switching copies existing entries without overwriting, retaining the old folder as `sessions.bak-<time>` beside the link. Switching back gives the account an empty folder. Adding an already signed-in folder preserves its contents.
- Claude generates `settings.json` by layering `settings.account.json` over `~/.claude/settings.json`. The account overlay stores Claude Code changes (e.g. `/model`) and the proxy, set at creation or with the card's globe button.
- Claude keeps a separate `.claude.json` for each account's identity, seeded from yours, with MCP servers kept in sync.

## Session routing

The `addHook("agent.open.before")` hook sets these variables on create, resume, refresh and import. Live moves use the daemon’s session reload. If only `paseo agent reload` is available, agents started by other plugins in background workspaces move at their next session start because the CLI cannot find them.

- Moves never interrupt a running turn, even one that ends at a limit. Reload cancels background shells and monitors left running. The 30-second check and moves off a limited account for idle agents wait for background work. Limit failover and requested moves proceed because background work can run for hours (e.g. a dev server). The plugin rechecks the agent just before reload. Automatic moves also require a minute without user activity to protect new messages. Only one move runs per agent at a time.
- A failover reload that fails to land (e.g. Paseo could not close the old session in time or did not answer within a minute) retries up to three times, 15, 30 and 60 seconds apart, while Paseo continues closing the old session. The timeline reports the final result. The follow-up waits for the new account. Turns ending during reload count against the old account until Paseo closes its session.
- Every 30 seconds, the plugin checks open agents and moves those on unusable accounts (limited, signed out, disabled or removed) to their routed accounts. This catches limits detected in usage and moves waiting for turns that never ran. Agents on usable accounts move only on request or at the next session start, even when routing has changed (automatic switching off, cleared limit or restart lost a move). The button shows the pending move. A failed move is not retried for 30 minutes. The timeline notes it once and the move takes effect at the next session start.

Custom providers launched through `sandbox-run` (Workspace Sandbox's `<provider>-sandbox` profiles) use the sandbox sign-in and have no account button. The sandbox cannot access the host account home.

Paseo Subscriptions checks sign-in every 30 minutes and after failures suggesting sign-out ("Not logged in", 401 or "OAuth session expired and could not be refreshed"). All processes sharing a home share its token, and concurrent renewal can look like sign-out. The plugin marks a previously signed-in account signed out only if a second check 10 seconds later agrees.

## Plugin integrations

Plugins and scripts can pin an agent with `subscriptions.agents.account` like the account button, or keep it pinned beyond a provider limit with `allowLimited: true`. See [Plugin contracts](contracts.md#the-subscriptionsagentsaccount-rpc).

A plugin that stops a session at its own threshold below 100% (e.g. 95% weekly) can move it to a named account before Paseo Subscriptions detects the limit, instead of leaving it stopped while another account has room. See [Plugin contracts](contracts.md#the-subscriptionsagentsmove_before_limit-rpc) for `subscriptions.agents.move_before_limit`.

## Session recovery

Unrouted sessions run and count on the CLI login. This includes routing failures or timeouts over 15 seconds, sessions opened with the plugin off, and CLIs unavailable on the host (e.g. Cursor on macOS or Windows with a Linux registry).

- The button shows the pending move. It runs at the next session start or when the 30-second check finds the CLI login unusable.
- ChatGPT threads with history return to their pinned account, which holds that history. New threads and hand-offs on first open pin to the CLI login and write history there. A plugin-initiated move whose reload falls back this way counts as unsuccessful.
- Paseo Subscriptions forgets the session account when the agent closes and at startup for agents closed while the plugin was off. Agents that closed and reopened while it was off show the earlier account until their next session open.

Paseo waits up to 30 seconds for plugins. Move, reset and refresh buttons answer within about 20 seconds and let unfinished work continue. Timelines record completed switches. Account cards show limits refilled by completed resets.

## CLI sign-in

Sign-in runs the official CLIs:

- Claude: `claude auth login`.
- Codex: `codex app-server`'s account API.
- Grok: `grok login --oauth`, or `grok login --device-auth` for the code.
- Cursor: `cursor-agent login`.

Paseo Subscriptions delegates OAuth to the CLIs and never copies provider sign-ins between accounts. It can optionally copy MCP OAuth sign-ins. See [Share MCP sign-ins between Claude accounts](accounts.md#share-mcp-sign-ins-between-claude-accounts-optional).
