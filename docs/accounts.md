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

1. Open **Paseo Subscriptions** in the sidebar. It lists your Claude Code and Codex logins already.
2. Under Claude or ChatGPT (Codex), select **Add**, choose the subscription, then **Copy link**. Open the link in a private window to keep your claude.ai or chatgpt.com sign-in. **Open in browser** uses your default browser.
   - A browser on the host finishes the sign-in by itself.
   - Anywhere else, choose **Use a code on another device**. Paste the code Claude shows after sign-in, or enter Paseo's code on the ChatGPT page. Phones and hosts without a desktop (servers, containers, daemons started over SSH) use codes by default.
   - The plugin tells members of one ChatGPT Team or Business workspace apart by email. If Codex doesn't give the email, the plugin refuses to add another account from that workspace or to sign a member back in.

To renew a sign-in before it expires, open **More actions → Sign in again** on the account card. Use the same login to keep the account's settings and quota limits. For a different login, choose **Add** instead. On an added account's card, signing in with a different login is refused, and the account stays signed out until you use its own. An Antigravity account keeps its sign-in in that case. On a CLI login's card, a different login replaces the old one, in your terminal too. Update API keys on the card, and use `/login` inside Pi.

## Set defaults and switch accounts

[Account selection](routing.md) describes how new agents get an account, and [Switching at a limit](failover.md) what happens at a limit.

- **Make default** applies to new agents and to agents that follow the default. Open Claude agents switch at once, or after their turn if they are busy.
  - Turn off **Move agents to the new default** to keep open agents that follow the default on their current accounts, also when they reopen, unless that account is signed out, disabled or limited. New agents and agents closed at that moment use the new default. The setting is under Accounts → **Account settings → Setup** and under **Settings → Plugins → Paseo Subscriptions** (called "plugin preferences" below).
  - Agents kept this way still switch at limits. To use the new default, select **Follow default** from the account button or enter `/account default`.
- **The account button in an agent's message box** moves that agent. Its tooltip and the heading of the phone menu name the provider (for example `Claude account: work`). While a move waits, the button shows both accounts (for example `personal → work`), and the first stays active until the agent reopens. The tooltip says when that is: when the agent is idle, when its turn or its background work ends, or at the next session start. If a reload fails, the button and the timeline say so and why.
- Automatic switching skips limited accounts. When several account-wide windows are full, the account is available again after the last of them resets. A limit on one model blocks only agents that use that model. Choose another account or, if there is room left, click **Mark as available again**.
- Enter **`/account work`** in the message box to switch, or `/account default` to follow the default again.
- **⌘K → "Make … the default"** sets the default from the keyboard.
- **Account display → Hide and disable CLI logins** applies to this host. It takes each CLI login out of use as soon as another account can replace it. An added account paused for that login takes its place. Pi's login, and any login without a replacement, stays visible. With paid fallback on, this can cause charges. Removing the last account that stood in for a login brings the login back. Turning the setting off restores only the logins it disabled. If an enabled, signed-in added account already uses the same subscription, that account stays in use and replaces the login as the default. Your terminal sign-ins aren't touched.
- **Disable for now** (the pause button on the card) keeps the account signed in and stops routing to it. Agents move at once, or after their turn if they are busy, and return on **Enable account**. Existing ChatGPT conversations stay, because they can't change accounts. You can't disable a provider's last usable account. An account on an API key counts as usable here only if [paid fallback](failover.md#when-every-account-of-a-provider-is-out) can use it.

## The Account control in the message box

New-agent tabs and New workspace show an **Account** control for each provider with several accounts (for example **Claude account** or **ChatGPT account**). Hiding the account button hides this control too.

- The first entry, **Automatic**, leaves the choice to routing. It shows the next account and the reason: the default, a one-time pick or the selected strategy.
- If you choose an account, the agent starts there and stays there, as with the account button. Automatic selection doesn't apply, and a next-agent pick is kept for an agent without a choice.
- The list leaves out signed-out and disabled accounts and accounts at their quota maximum, and also limited ones when automatic switching is on. If your choice can't be used any more when you send the message, normal routing applies.

After the first message, the control stays in place and shows the agent's account.

- On desktops and in browsers, except in phone layouts, the control shows an icon, the account name with its highest window usage (for example `work · 71%`) and a chevron, with a tooltip on hover. Its menu opens above the message box and lists names, states, usage on a second line and reset times. It has the same actions and confirmations as the account button. Paseo's own lists have one line per entry and no room for this.
- Phone and tablet apps, phone layouts and the model sheet of a narrow window list the usage beside each account. Phone layouts and the model sheet leave out a reset a day or more away unless that limit is reached: the row has one line. Selecting an account moves the agent. The last entries restore the default and open Accounts (the second one isn't in a narrow window's model sheet).
- A narrow message box puts the control under the model and shows the usage in a pill above. The pill follows tab changes and resizing by checking the layout, tab visibility included, every 0.5 seconds. Native mobile apps can't tell whether a tab is visible, so they always show the pill. Phones have no room for the control, and tablets show both.
- While a wide message box shows the control with its own menu, there is no pill. Beside Paseo's own list, the pill stays for actions that need a confirmation: at a limit, a banked reset or **Continue on ChatGPT** (or Claude), and on a host with OpenCode, **Continue on OpenCode** for Claude.

Turn off **Keep usage visible** (Accounts → **Account settings → Setup → Composer**, or plugin preferences) to show only the account name in the control and no usage pill, even when the control is hidden. The pill then appears only for those confirmations.

- An older agent gets the control when its session next opens, usually with the next message.
- The control finds its agent through metadata written when the session opens (`subscriptions.agent`). If writing it fails, only the account button is available.

To choose an account from a script, set `subscriptions.account` in the creation metadata to the account ID from `$PASEO_HOME/paseo-subscriptions/data/state.json`, for example `paseo.agents.create({ …, metadata: { "subscriptions.account": "claude-main" } })`. The plugin reads it once, at creation.

## Pick the account for the next new agent

Use **⌘K → "Next new … agent: use …"** or the **plus-square** button on a card to choose the account for this provider's next new agent on this daemon.

- The pick applies to whichever new agent comes first, from any device, the CLI, another agent or a schedule. That agent uses the pick up even if the account can't be used (signed out, disabled, or limited with automatic switching on), and normal routing then applies. Later agents follow the selected strategy.
- Picking the same account again cancels the pick. So does removing, disabling or signing out the account. An unused pick expires after 10 minutes without a notice.
- Agents that have an account already, resumed conversations, background agents and Paseo's helpers for branch names, commit messages and PR texts don't use the pick.

## Claude terminal scripts

A fresh install puts Claude scripts in `$PASEO_HOME/paseo-subscriptions/bin` (normally `~/.paseo/paseo-subscriptions/bin`). On an existing install, select **Accounts → Claude → Provider setup → Migrate scripts** to keep managed scripts in both places, there and in `~/.claude-config`, with the same command names. Copy the new PATH line to your shell profile. The old line still works, and scripts that the plugin no longer manages may still need it. Migrating doesn't change account homes, credentials or shell profiles. Setting `ZEROSUB_LAUNCHER_DIR` changes where scripts are written and hides the migration.

## Share MCP sign-ins between Claude accounts (optional)

Claude Code keeps MCP OAuth sign-ins (Linear or Notion, for example) per account, so you may have to sign in again after a switch. **Share MCP sign-ins** (off by default) gives every account the newest sign-in for each server. Leave it off if your accounts use different identities on one server, such as a work and a personal Linear.

- Every 30 seconds the plugin compares each server's `mcpOAuth` entry in `.credentials.json` between the CLI login and each added account. It fills in a missing token whatever its expiry. It replaces an existing token only when both have an expiry and the other one's is later. A new or refreshed sign-in reaches every account within a minute.
- The plugin reads the file again under Claude Code's `.storage-write.lock` and changes only `mcpOAuth`. It never copies or changes the Claude sign-in, and never creates `.credentials.json` for a signed-out account.
- It removes servers it filled in from the account's `mcp-needs-auth-cache.json`, so new sessions can use them at once. An open session may need `/mcp` to reconnect.
- Signing out of a server revokes the shared token for every account. Signing in again on any account restores access and revokes the old tokens, so the other accounts have to wait for the next sync.
- Accounts often refresh a token at the same time, shortly before it expires. A server that issues a new refresh token each time may leave an account with a used one, which then needs `/mcp`. A server that treats reuse as theft may sign out every account.
- Turning sharing off stops the copying and leaves the copied sign-ins in place.
- Sharing works only with `.credentials.json`. Sign-ins in the macOS Keychain or Windows Credential Manager aren't supported.

## Several hosts

Install Paseo Subscriptions on every daemon host whose agents should use it. All installs share one **Paseo Subscriptions** entry in the sidebar, with a host picker at the top.

- Accounts, defaults and preferences belong to one host, and sign-ins are stored on the host where the agents run. The Accounts screen and the sign-in dialog name the host.
- An account button belongs to its agent's host. **Manage accounts…** opens Accounts on that host.
- Sign in on each host. The plugin never copies sign-ins between hosts: Claude and ChatGPT both rotate tokens, so hosts that share one sign each other out. Separate sign-ins to one account share its limits, so each host sees the combined usage and switches when it runs out.
- Phones and hosts without a desktop sign in with a code by default. For a remote host with a desktop, choose **Use a code on another device** unless you are sitting at that computer.
- A banked reset refills the account on every host. Before the plugin spends one by itself, it checks the limit with the provider again, so two hosts don't spend a reset on the same limit.
