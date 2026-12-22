# Accounts and sign-in

[All guides](../README.md#guides)

- [Add an account](#add-an-account)
- [Set defaults and switch accounts](#set-defaults-and-switch-accounts)
- [The Account control in the message box](#the-account-control-in-the-message-box)
- [Pick the account for the next new agent](#pick-the-account-for-the-next-new-agent)
- [Claude terminal scripts](#claude-terminal-scripts)
- [Share MCP sign-ins between Claude accounts (optional)](#share-mcp-sign-ins-between-claude-accounts-optional)
- [Several hosts](#several-hosts)

## Add an account

1. Open **Paseo Subscriptions** in the sidebar for existing Claude Code and Codex logins.
2. Under Claude or ChatGPT (Codex), select **Add**, choose the subscription, then **Copy link**. Use a private window to preserve your claude.ai or chatgpt.com sign-in. **Open in browser** uses your default browser.
   - A browser on the host completes sign-in automatically.
   - Elsewhere, choose **Use a code instead**. Paste Claude's post-sign-in code or enter Paseo's code on the ChatGPT page. Phones and desktopless hosts (servers, containers, daemons started over SSH) default to codes.
   - Email distinguishes ChatGPT Team or Business members sharing a workspace. If Codex omits it, the plugin refuses to add another account from that workspace or sign a member back in.

To renew a sign-in before it expires, open **More actions → Sign in again** on the account card. Use the same login to keep the account’s settings and quota limits. For a different login, choose **Add**. Update API keys on the card and use `/login` inside Pi.

## Set defaults and switch accounts

[Automatic selection](routing.md) governs new agents. [Failover](failover.md) governs switches at limits.

- **Make default** applies to new agents and agents following the default. Open Claude agents switch immediately or after their busy turn.
  - Turn off **Move agents to the new default** (Accounts → **Account settings → Setup** or **Settings → Plugins → Paseo Subscriptions**, below "plugin preferences") to pin open default-following agents to their current accounts across reopens unless signed out, disabled or limited. New and currently closed agents use the new default.
  - Pinned followers still switch at limits. Select **Follow default** from the account button or enter `/account default` to adopt the new default.
- **The account button in an agent's message box** moves that agent. Its tooltip and phone menu heading distinguish matching names by provider (for example `Claude account: work`). During moves the button shows both accounts (for example `personal → work`). The first remains active until reopen. The tooltip shows when (idle, turn end, background work ends or next session start). The button shows reload failures and reasons. The timeline also records failures.
- Automatic switching skips limited accounts. When several account-wide windows are full, the last reset determines availability. Model-specific limits block only agents using that model. Choose another account or, if room remains, click **Mark as available again**.
- **`/account work`** in the message box, or `/account default` to follow the default again.
- **⌘K → "Make … the default"**.
- **Account display → Hide and disable CLI logins** applies to this host. It sets CLI logins aside as eligible replacements become available. Pi and logins without replacements stay visible. Paid fallback can incur charges. Removing the last account that stood in for a login brings the login back. Turning it off restores only logins the switch disabled, unless an added login already uses the same subscription. Terminal sign-ins stay intact.
- **Disable for now** (card pause button) keeps the account signed in and stops routing to it. Agents move immediately or after their busy turn and return on **Enable**. Existing ChatGPT conversations stay because they cannot change accounts. The provider's last usable account cannot be disabled.

## The Account control in the message box

For providers with multiple accounts, new-agent tabs and New workspace show an **Account** control (for example **Claude account**, **ChatGPT account**). Hiding the account button also hides this control.

- The first entry leaves routing open and shows whether the effective choice is the default, a next-agent pick or **Automatic** (most room when spreading or when the default cannot accept a new agent).
- Like the account button, an explicit choice starts and pins the agent there, overriding automatic selection and preserving the next-agent pick for an unspecified choice.
- The list excludes signed-out and disabled accounts, plus limited accounts when automatic switching is on. If the choice becomes ineligible before sending, normal routing applies.

After the first message, the control stays in place and shows the agent's account.

- Outside phone layouts, desktop and browser pills show an icon, usage (for example `5h 71 · 7d 66`), chevron and hover tooltip. The account button's menu opens above the pill with names, states, second-line usage and reset times, plus identical actions and confirmations. Paseo's single-line lists lack space for these details.
- Phone and tablet apps, phone layouts and narrow-window model sheets list usage beside each account. Selecting one moves the agent. The final entries restore the default and open Accounts.
- Narrow composers move the control under the model and show the usage pill above the message box. Layout checks (including tab visibility changes) and half-second polling update the pill on tab changes and resizing. Native phone and tablet apps cannot detect visibility and always show the pill. Phones lack space for the control. Tablets show both.
- The pill also stays visible for actions requiring confirmation: a limited account with an alternative, or **Continue on OpenCode** for Claude on a host with OpenCode.

Turn off **Keep usage visible** (Accounts → **Account settings → Setup → Composer**, or plugin preferences) to restore the old behavior. The control shows the account name and suppresses the pill even when hidden.

- Older agents get the control at the next session open (usually the next message).
- Only session-open metadata (`subscriptions.agent`) identifies the agent to the control. If writing it fails, only the account button remains available.

Set `subscriptions.account` in creation metadata to the account ID from `$PASEO_HOME/paseo-subscriptions/data/state.json`, for example `paseo.agents.create({ …, metadata: { "subscriptions.account": "claude-main" } })`. Paseo Subscriptions reads it once at creation.

## Pick the account for the next new agent

Use **⌘K → "Next new … agent: use …"** or the card's **plus-square** button for this provider's next new agent on this daemon.

- The pick overrides spreading across devices, CLI, other agents and schedules. Even an ineligible pick (signed out, disabled or limited with automatic switching on) is consumed. Normal routing then applies. Subsequent agents follow the selected strategy.
- Picking the same account again, removing it, disabling it or signing it out cancels the pick. Unused picks expire silently after 10 minutes.
- Excludes existing assignments, resumed conversations, background agents and Paseo's branch-name, commit-message and PR-text helpers.

## Claude terminal scripts

Fresh installs put Claude scripts in `$PASEO_HOME/paseo-subscriptions/bin` (normally `~/.paseo/paseo-subscriptions/bin`). For existing installs, select **Accounts → Claude → Provider setup → Migrate scripts** to keep managed scripts in sync with `~/.claude-config`, preserving their command names. Copy the new PATH line to your shell profile. The old line still works and may also be needed for scripts the plugin no longer manages. Migration leaves account homes, credentials and shell profiles untouched. Setting `ZEROSUB_LAUNCHER_DIR` overrides the script location and hides migration.

## Share MCP sign-ins between Claude accounts (optional)

Claude Code stores MCP OAuth sign-ins (for example Linear, Notion) per account, so switching may require signing in again. **Share MCP sign-ins** (off by default) shares each server's sign-in across accounts. Leave it off for separate identities on one server (for example work and personal Linear). The newest sign-in wins.

- Every 30 seconds, sync each server's `mcpOAuth` entry in `.credentials.json` between the CLI login and each added account. Fill missing tokens regardless of expiry. Replace existing tokens only when both expire and the source expires later. Sign-ins and refreshes propagate within a minute.
- Reread under Claude Code's `.storage-write.lock` and change only `mcpOAuth`. Never copy or change the Claude sign-in or create `.credentials.json` for signed-out accounts.
- Remove imported servers from the account's `mcp-needs-auth-cache.json` so new sessions can use them immediately. Open sessions may need `/mcp` to reconnect.
- Signing out revokes shared tokens everywhere. Signing in again on any account restores access but revokes old tokens, so other accounts must wait for sync.
- Accounts often refresh together near expiry. Servers rotating refresh tokens each time may leave spent tokens requiring `/mcp`. Servers treating reuse as theft may sign out all accounts.
- Turning sharing off stops copying and leaves copied sign-ins in place.
- Sharing uses only `.credentials.json`. macOS Keychain and Windows Credential Manager sign-ins are unsupported.

## Several hosts

Install Paseo Subscriptions on every daemon host whose agents should use it. Multiple installations share one **Paseo Subscriptions** sidebar item with a host picker at the top.

- **Accounts, defaults and preferences are per host.** Sign-ins live on the agent host. Accounts and the sign-in dialog identify the host.
- **Account buttons are host-specific.** **Manage accounts…** opens Accounts on the agent's host.
- **Sign in separately on each host.** The plugin never copies sign-ins between hosts. Both providers rotate tokens, so sharing tokens signs hosts out. Separate sign-ins share account limits. Hosts see combined usage and switch at exhaustion.
- **Remote sign-in.** Phones and desktopless hosts default to code sign-in. For a remote desktop host, choose **Use a code instead** unless you're at that computer.
- **Banked resets refill the account on every host.** Automatic use rechecks the provider limit first, preventing two hosts from spending resets on the same limit.
