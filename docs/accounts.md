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

1. Open **Paseo Subscriptions** in the sidebar to see your existing Claude Code and Codex logins.
2. Under Claude or ChatGPT (Codex), select **Add**, choose the subscription and select **Copy link**. Signing in through a private window preserves your claude.ai or chatgpt.com sign-in. **Open in browser** uses your default browser.
   - A browser on the host completes sign-in automatically.
   - Elsewhere, choose **Use a code instead**. For Claude, paste the code shown after sign-in. For ChatGPT, enter the Paseo code on the page. Phones and hosts without desktops (servers, containers, daemons started over SSH) default to code sign-in.
   - Members of one ChatGPT Team or Business workspace can each be added. Email distinguishes them. If Codex omits it, the plugin refuses to add a second account from that workspace or sign a member back in.

To renew a sign-in before it expires, open **More actions → Sign in again** on the account card. Use the same login to keep the account’s settings and quota limits. For a different login, choose **Add**. Update API keys on the card and use `/login` inside Pi.

## Set defaults and switch accounts

[Automatic selection](routing.md) governs new agents. [Failover](failover.md) governs switches at limits.

- **Make default** applies to new agents and agents following the default. Open Claude agents switch immediately or after their busy turn.
  - To keep open agents on their current accounts, turn off **Move agents to the new default** (Accounts → **Account settings → Setup** or **Settings → Plugins → Paseo Subscriptions**, below "plugin preferences"). Open agents following the default stay pinned across reopens unless the account is signed out, disabled or limited. New and currently closed agents use the new default.
  - These agents still switch at a limit. To adopt the new default, select **Follow default** from the account button or enter `/account default`.
- **The account button in an agent's message box** moves that agent. Its tooltip and phone menu heading show provider and account (e.g. `Claude account: work`) to distinguish matching names. During a move it shows both accounts (e.g. `personal → work`). The agent uses the first until reopening. The tooltip gives the timing (idle, turn end, background work ends or next session start). Reload failures appear on the button with the reason and in the timeline.
- With automatic switching on, selecting a limited account is refused because the agent would switch away. Choose another account or click **Mark as available again** if it has room. A provider's model-specific limit (e.g. **Weekly · Fable**) blocks only agents on that model, with an explanatory message.
- **`/account work`** in the message box, or `/account default` to follow the default again.
- **⌘K → "Make … the default"**.
- **Disable for now** (card pause button) keeps the account signed in and stops routing to it. Agents move immediately or after their busy turn and return on **Enable**. Existing ChatGPT conversations stay because they cannot change accounts. The provider's last usable account cannot be disabled.

## The Account control in the message box

New-agent tabs and the New workspace screen show a provider-specific **Account** control (e.g. **Claude account**, **ChatGPT account**) when the provider has multiple accounts. The account button's preference also hides this control.

- The first entry leaves the account unspecified and shows the effective route: default, next-agent pick or **Automatic** (most room when spreading is on or the default cannot accept a new agent).
- Choosing an account starts and pins the agent there, like the account button. It overrides automatic selection and leaves the next-agent pick for an agent with no explicit choice.
- The list excludes signed-out or disabled accounts and, with automatic switching on, limited accounts. If a choice becomes ineligible before sending, normal routing applies.

After the first message, the control stays in place and shows the agent's account.

- Desktop app and browser outside phone layouts use the account pill with icon, usage (e.g. `5h 71 · 7d 66`), chevron and hover tooltip. It opens the account button's menu above the pill, with names, states, second-line usage and reset times, and the same actions and confirmations. Paseo's single-line lists cannot fit those details.
- Phone and tablet apps, phone layouts and the model sheet in narrow windows use a list with usage beside each account. Choosing an account moves the agent. The last entries restore the default and open Accounts.
- In a narrow composer, Paseo moves the control under the model and shows the usage pill above the message box. Visibility is checked at layout (including tab visibility changes) and every half second, so tabs and resizing update the pill. Native phone and tablet apps cannot detect visibility and always show the pill. Phones lack room for the control. Tablets show both.
- The pill also stays visible for actions requiring confirmation: a limited account with an alternative, or **Continue on OpenCode** for Claude on a host with OpenCode.

Turn off **Keep usage visible** (Accounts → **Account settings → Setup → Composer**, or plugin preferences) to restore the old behavior. The control shows the account name and suppresses the pill even when hidden.

- Older agents get the control at the next session open (usually the next message).
- The control identifies the agent solely through metadata (`subscriptions.agent`), written at session open. If the write fails, only the account button is available.

Set `subscriptions.account` in creation metadata to the account ID from `$PASEO_HOME/paseo-subscriptions/data/state.json`, for example `paseo.agents.create({ …, metadata: { "subscriptions.account": "claude-main" } })`. Paseo Subscriptions reads it once at creation.

## Pick the account for the next new agent

Use **⌘K → "Next new … agent: use …"** or the account card's **plus-square** button to pick the account for the next new agent of that provider on this daemon. It applies across devices, CLI, other agents and schedules, overrides spreading and is consumed even if the account becomes ineligible (signed out, disabled or limited with automatic switching on). In that case normal routing applies. Subsequent agents follow the selected routing strategy. Removing, disabling or signing out the account cancels the pick, as does choosing it again. Unused picks expire silently after 10 minutes. Existing account assignments, resumed conversations, background agents, and Paseo's branch-name, commit-message and PR-text helpers are excluded.

## Claude terminal scripts

Fresh installs put Claude scripts in `$PASEO_HOME/paseo-subscriptions/bin` (normally `~/.paseo/paseo-subscriptions/bin`). On an existing install, select **Accounts → Claude → Provider setup → Migrate scripts** to keep managed scripts in sync with `~/.claude-config`, preserving their command names. Copy the new PATH line to your shell profile. The old line still works and may also be needed for scripts the plugin no longer manages. Migration leaves account homes, credentials and shell profiles untouched. Setting `ZEROSUB_LAUNCHER_DIR` overrides the script location and hides migration.

## Share MCP sign-ins between Claude accounts (optional)

**Share MCP sign-ins** is off by default. Claude Code stores each account's MCP OAuth sign-ins separately (e.g. Linear, Notion), so switching accounts can require signing in again. Sharing makes each server's sign-in available across accounts. Keep it off if you use different identities on the same server (e.g. work and personal Linear), because the newest sign-in wins.

- Every 30 seconds, sync each server's `mcpOAuth` entry in `.credentials.json` between the CLI login and each added account. Copy to an account with no token, or replace its token when both have expiries and the source expires later. Tokens without an expiry only fill missing tokens. Sign-ins and refreshes propagate within a minute.
- Reread under Claude Code's `.storage-write.lock` and change only `mcpOAuth`. Never copy or change the Claude sign-in or create `.credentials.json` for signed-out accounts.
- Remove imported servers from the account's `mcp-needs-auth-cache.json` so new sessions can use them immediately. Open sessions may need `/mcp` to reconnect.
- Signing out revokes the shared tokens everywhere. Signing in again also revokes the old tokens, so other accounts wait for the replacement to sync. Sign in on any account to restore access.
- Accounts tend to refresh shared tokens near expiry together. Servers that rotate refresh tokens each time can leave an account with a spent token requiring `/mcp`. Servers that treat token reuse as theft may sign out all accounts.
- Turning sharing off stops copying and leaves copied sign-ins in place.
- Sharing uses only `.credentials.json`. macOS Keychain and Windows Credential Manager sign-ins are unsupported.

## Several hosts

Install Paseo Subscriptions on every daemon host whose agents should use it. With multiple installations, Paseo shows one **Paseo Subscriptions** sidebar item with a host picker at the top.

- **Accounts, defaults and preferences are per host.** Sign-ins live on the agent host. Accounts and the sign-in dialog identify the host.
- **An agent's account button belongs to its host.** **Manage accounts…** opens Accounts for that host.
- **Sign in separately on each host.** The plugin never copies sign-ins across hosts. Both providers rotate tokens, so sharing a token signs the hosts out. Separate sign-ins work. Limits are per account, so hosts see combined usage and switch at exhaustion.
- **Remote sign-in.** Phones and desktopless hosts default to code sign-in. For a remote desktop host, choose **Use a code instead** unless you're at that computer.
- **Banked resets refill the account on every host.** Automatic use rechecks the provider limit first, preventing two hosts from spending resets on the same limit.
