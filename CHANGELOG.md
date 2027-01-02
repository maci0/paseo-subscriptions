# Changelog

This file lists the notable changes to Paseo Subscriptions.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

A change to the `subscriptions.*` RPCs, the `subscriptions.state` view (`StateViewSchema.version`), the stored registry or the `zerosub-switch` timeline row (`SWITCH_ROW_VERSION`) is breaking when a stable field is renamed, removed or changes its meaning (see [Plugin contracts](docs/contracts.md)).

A release is made by raising the version in `package.json`. The tag `v<version>` must match it, and this file must have a heading for that version before it is published.

Installs of ZeroSub, 1.x and 2.7 or earlier migrate once as [docs/migration.md](docs/migration.md) describes, with v2.10.0, the first release with `--resume`. Installs of 2.8 and later upgrade in place. Only the latest release receives security fixes ([SECURITY.md](SECURITY.md)).

## [Unreleased]

### Added

- Describe the actions that TurboPaseo Manager can run in the `managerActions` of `paseo-plugin.json`. Actions that take keys, codes or proxies are hidden from it.

### Fixed

- Keep upkeep and failover running after the caller disconnects or the handler returns.

### Compatibility

- Minimum Paseo is 0.23.0.

## [3.0.0]

- Open OAuth sign-ins and subscription websites in persistent, isolated browser profiles.
- Export and import account bundles with browser data and CLI credentials.
- Offer to import an existing host Claude login.

Minimum Paseo is 0.23.0. Existing 2.x registries upgrade in place.

## [2.31.1] - 2026-12-30

### Changed

- Use "Grok Build" consistently in account and provider labels.

### Fixed

- Align the README install command and Codex app-server handshake version with the current release.

### Compatibility

- Minimum Paseo is still 0.21.1.

## [2.31.0] - 2026-12-29

### Added

- Routing and failover activity feed (`subscriptions.activity`) showing recent routes, switches, limits, resets and fallbacks in the Accounts toolbar without logging secrets or emails.
- Per-provider aggregate pool health bar with ready, limited, signed-out and paused counts plus earliest reset when exhausted.
- `fill_first` routing strategy to concentrate new agents on one account at a time for prompt-cache reuse before spilling to the next.
- Multiple ordered model fallback rules (`modelFallbacks[]`) with cycle-safe chaining up to three hops, keeping legacy `modelFallback` compatible.
- Bulk family pool controls (`subscriptions.accounts.family_action`: clear limits, enable all, pause non-default) and per-family usage refresh.
- Registry backup snapshot listing and safe atomic restore UI (`subscriptions.backups.list`, `subscriptions.backups.restore`) under Setup settings.
- Optional automatic resume of rate-limited subscription agents once quota returns (`autoResumeAfterLimit`).

### Changed

- Match Paseo's own controls: the Account control in the message box has their size, colors and corners, and its menu and all tooltips have Paseo's corners, color and shadow.
- Mark how much of each usage window has passed with a gap in its bar. Usage beyond the gap is ahead of the window's pace. The tooltip gives the percentage.
- Show the account's name and its highest usage on the Account control and the account pill, for example "work · 71%", and spell out the windows in their menu and tooltip, with reset times as on the cards, for example "resets in 2h 14m". A phone's one-line list gives a reset only for full windows. The pill shortens a long name instead of cutting off the percentage.
- Hide the account pill while the message box shows the Account control with the same menu. On hosts with OpenCode both were shown for Claude agents.
- Show dates in one format, for example "Dec 31", on cards, in **Plan** and in reset notes, and word **Next actions** as "5-hour: 70% left until 14:13".
- Shorten labels: **Host credentials** for Bedrock, **Fork Claude chats to** in the handoff settings, **None** for no backup provider, **Account** and **Host gcloud** in the Vertex AI list of **Plan**, "$12.34 spent" in the phone table, **Cancel** during sign-in, **Save** in the budget, renewal and Fast mode forms, and **Default sessions folder** and **Fast mode until Jan 3** in a card's actions. **Save skipped models** shows only once the list has changed.
- Name the button **Check again** while the settings of a Vertex AI account, or of a Bedrock account AWS refused, are unedited. It said **Save**.
- Show credits and extra usage right under the usage bars of an open card. They came after its settings.
- Shorten the notes in the folder, proxy, API, budget and Fast mode forms, in Pi's setup and in **Preview**, and some hints in settings. Times, rates, labels with their values and the arrows in menu paths stay together when a line wraps. On the web and desktop, a paragraph no longer ends in a single word on its own line. On narrow phones the line at the foot of a card wraps instead of being cut.
- Start only the first detail of a line with a capital, for example "Billed per use · fallback off", and start the reasons in **Preview** with one.
- Show a plan's monthly price with its currency sign, for example "€22.50/mo".
- Highlight the selected account in **Preview**.
- Say "No changes yet." in the Fast mode, account folder, proxy and rename forms too while their **Save** is off for that reason, and "Enter a name." for an empty name.
- Call Muse Code by its full name in forms, menus and messages too. They said Muse.
- Show one button to clear a filter that no account matches. There were two, and a sentence that repeated them.
- Suggest a fitting name for an OpenAI API account ("OpenAI"), an Antigravity gateway ("Gateway") and a Vertex AI account ("Vertex AI"). They said "API or Gateway" or "Work".
- Say in the confirmation to remove a Vertex AI account that the account's folder moves to the trash. It could be read as the folder of your service account file.
- Say under **Add → Vertex AI** that the account is used only when you choose it, in the words of the other paid choices.
- Say **None** in an empty **Skip models** field. It suggested Claude and GPT models on every account, Grok and Muse Code included.
- Shorten the key type of Claude API accounts to **Token (Bearer)**, and call it a token, not a key, in the rest of their form. The menu cut it off, and on phones it pushed the menu below its label.
- Show one line, not two, on a paid API account's card before its first tokens of the month.
- List **Continue on OpenCode (new agent)…** and a banked reset an agent doesn't need yet below the accounts in the account button's menu, with the other actions. **Continue on OpenCode (new agent)…** has the fork icon of its confirmation.
- Line up the account button's menu and its confirmations with the title of a phone's sheet, and give the menu the edge of Paseo's own menus. Both were 4 px further in.
- Drop the tooltips of **Rename**, **Retry** and **Restart sign-in**, which repeated their labels, and shorten others.
- List discovered Vertex AI deployments in rows of their own. Wrapped ones ran together.
- Line up icons, buttons, notes, badges and usage bars on cards, in dialogs, settings and menus, with the same spacing and corners in light and dark themes, on desktops and phones.
- Redraw the plugin's icon with square corners and sharp edges.

### Fixed

- Show the whole menu of the Account control where the window has room. It ended at 440 px.
- Show the whole focus ring of a card's drag handle. The avatar covered its right side. Its corners are rounded like the others'.
- Close a confirmation in that menu with Escape. The key did nothing after a click.
- Keep a dialog in place in a phone's browser. Focusing its field while the sheet slid in moved the sheet to the top and could cut off a long form, so the field isn't focused there.
- Fit an account's usage on its row in phone lists. Resets a day or more away are left out unless that limit is reached.
- Show a Pi login as **Ready** in the table. It said **Stale**, though Pi reports no usage.
- Show **Held back** in the table for an account that pacing holds back, as on its card. It said **Ready**.
- Line up the fields of the budget form, two in a row. At some widths a wrapped label pushed one down.
- Show wrong values in the budget and renewal forms in red, all at once, before what's still empty. For a date that doesn't exist, the renewal and Fast mode forms now say "Enter a real date (YYYY-MM-DD)."
- Refuse an `http://` address of an Azure endpoint or a remote Antigravity gateway in red while it's typed, not after **Add account**. For Claude and Pi accounts, the warning that `http://` is unencrypted is amber.
- Show in red, in the handoff and backup settings, that a provider's models can't be loaded or that the saved OpenCode model is gone. These looked like ordinary hints.
- Say only that new agents can use an account just added for Grok or Muse Code. The dialog promised that the account button moves agents to it, but their conversations stay on their account.
- Keep a file path on the host out of the message shown when a provider's models can't be read.
- Show why preferences can't be loaded in a card with **Reload** and **Restore**, and keep a space below their loading and save messages. These ran into the tabs or the first provider's name.

### Compatibility

- Minimum Paseo is still 0.21.1.

## [2.30.0] - 2026-12-26

### Changed

- Inset usage slider tracks so thumbs sit flush at 100%, widened desktop window labels for multi-word model names, removed extra empty height on single-column compact cards, boxed disabled avatars consistently, and balanced card footer spacing.
- Widened table status columns to avoid wrapping, aligned timeline row icons with first-line text, scoped planning buttons to compact width, added persistent column labels to per-model price inputs, combined sign-in footer actions into one row, and framed the Vertex OpenCode switch in a settings card.

### Compatibility

- Minimum Paseo is still 0.21.1.

## [2.29.0] - 2026-12-25

### Changed

- Development runs on Bun 1.5.0, and `bun check` replaces `tsc` for type checks.
- A damaged `settings.account.json` or Pi `zerosub.json` is refused, with its path in the error. Its older kept copy, used until now, could lack the account's proxy or hold an old key.
- RPC inputs refuse account, agent and sign-in IDs over 256 characters.
- Added ChatGPT accounts keep MCP sign-ins of their own on hosts where Codex stores them in a file. They used the CLI login's, so sign in to those servers once for each account.
- The SBOM lists each package's own dependencies, hex SHA-512 hashes and valid package URLs for scoped packages.

### Fixed

Switching and routing:

- Fall back to AWS Bedrock for Claude agents in Auto mode, Paseo's default, and in an unknown mode. They were left at the limit because Paseo was thought to refuse Auto mode there. It doesn't.
- Record a limit on the account the agent really runs on. After the plugin was installed or reloaded, an agent kept open by a running turn, background work or a subagent was recorded on its next account too early, so that account showed "Limit reached" with room left. The same question no longer uses up a next-agent pick or drops an agent's pinned account.
- With **Available quota**, count new agents only against limits an account has. After eight quick starts, an account without a 5-hour limit ranked as low as one with its week nearly used, and further agents went to that one.
- Prefer a near ChatGPT weekly reset also when a plan has no 5-hour window.
- Stop bouncing agents to an account whose banked reset can't be spent. A failed automatic reset is left alone for 30 minutes.
- Try the other accounts' banked resets, not only the stopped agent's own, before a paid API or another provider.
- Send one reset request per subscription, also when the CLI login and an added account share it. Finding that an account already has room no longer counts as a spent reset.
- Use no second banked reset when the reply to the first got lost or cut off but it went through, also after a restart or the removal of the account that asked. A request that spent nothing no longer blocks automatic resets until the next manual refresh, and one refused for an earlier sign-in doesn't count against the next.
- When another account's reset is already running, wait for it instead of giving up.
- Ignore a limit notice, and a usage reading, from before a reset. Both could mark the refilled account full again.
- Limit only the model that Claude Code names when it needs usage credits, and only Fable when its spend limit is reached while the shared windows have room. Recognize credits that run out during a reply, the spend limits of LLM gateways, weekly resets given as a weekday, and more of Claude Code's sign-out messages.
- Recognize Antigravity's other limit messages ("You have exhausted your quota on this model.", third-party and 5-hour limits, an empty prepaid balance, too few AI credits) and a sign-in that expires during a turn, so agents move on.
- Don't take a reply that quotes an old limit notice, or another service's expired token, for the account's own.
- Recognize Anthropic keys that are out of credit, disabled or from a disabled organization, and OpenAI API keys that are out of quota, at a spend limit or refused, so agents move on. Long error messages, such as an AWS access denial, are read too.
- Keep a Pi account's Anthropic key in use when another provider refuses its own key.
- Name the paid account the agent landed on in its timeline.
- Don't fork a stopped agent that was used again while the fork was being prepared.
- Keep retrying a move whose reload timed out, also with **Resume Codex in the same tab**, and don't take a thread for moved to another ChatGPT account before a turn has run there.
- A retried move finds a chat that a message has opened on the new account in the meantime, and notes the move as made. A move in the same tab that Paseo never confirmed no longer counts as made when the chat closes before a turn has run, and is noted as made when the first turn on the new account starts. If it lands before Paseo refuses a second try, the chat stays on the new account.
- Go back to the first ChatGPT account when the other one can't read the thread, also after a plugin restart, an idle close or a second switch. From then on that chat opens new tabs. Until a turn has completed, the first account can't be removed, and removing the other one, once the chat is archived, returns the thread. A move that's still waiting is canceled when you pick the account the thread runs on, its work continues elsewhere, its account has room again or the other one can't take it, also when the chat was closed, and the timeline says that the thread stays.
- When the work already continues in another agent, say so instead of claiming that a follow-up was sent. **Continue on …** then names that agent, and no second copy is started, unless the other agent was archived. With several, it names the one used last.
- Add the timeline notes that Paseo refuses for a closed chat when its next turn starts. They were lost. One about a switch still to come then says that it was made, if it was.
- Move an agent off a signed-out account also when another agent, or the regular check, found the same sign-out at that moment.
- Read a CLI login that seems signed out a second time before moving its agents. Claude Code may just be renewing it.
- Handle each message that fails before its turn starts. The second in a row with the same error was ignored.
- Count only moves that happened by themselves, those that waited for a turn included, toward the four switches in ten minutes.
- Let a throttled paid account's agents use a banked reset before they move to another paid account.
- Lift the limit and carry the agent on when **Use reset** finds that the account has room again. A credit limit stays until it ends. A closed chat's button can use the reset it offers.
- Name the account new agents really use when an agent stays at its limit.
- Choose again after trying banked resets, so an account that got room meanwhile is used, and leave idle agents where they are instead of moving them to a paid API while a banked reset is usable.
- Keep the account you pick while a failed turn is still being handled, or while a move in the same tab waits.
- Don't move idle agents to another entry of the same subscription to balance use.
- Include the whole conversation, parallel tool calls too, in hand-offs to another agent.

Usage:

- Count a forked or rewound Codex thread's own tokens only, without the original's, also when Codex compacted it, another turn follows at once or the plugin missed the first one, and count cache writes. Without a rate of their own, they cost the input rate.
- Count no Azure or Bedrock tokens for a message that never started, note no missing count for a first turn that Azure refused, and leave what a subscription used just before a move out of Bedrock's count.
- Amounts in yen, won, dong and Chilean pesos are no longer divided by 100.
- An account over 100% of a limit counts as full. It was read as having no limit.
- A full window without a reset time limits the account for an hour, and again while readings show it full.
- A fresh reading can bring a limit's end forward, not only push it back. A limit that a reading set lifts with the first reading that shows room, no longer after 15 minutes.
- **Mark as available again** works on Antigravity accounts with a full window.
- Keep showing banked resets when Anthropic rate-limits a usage check.
- Pace after an idle stretch counts the idle time, so forecasts are no longer too steep.
- Usage readings, sign-in checks and automatic moves go on after the host's clock is set back. They waited until it had caught up.
- Changing a budget's rollover keeps the spend counted in the current cycle.
- A limit notice marks the account's own window full rather than one model's that resets at the same time.
- Usage alerts fire again in each period of a window that has no reset time.
- Remind of a renewal or an expiring reset once when two entries share the subscription, also when one was disabled by hand, and forget the renewal date when a login changes to another subscription. An entry that's out of use for the other takes no renewal date. Removing one of the two leaves its date to the other, also to one that is hidden or disabled.

Accounts and sign-in:

- Added Claude accounts, their terminal scripts included, no longer run on Bedrock, Vertex or another cloud provider that the daemon's or shell's environment selects, nor on its Anthropic profile or workload identity. The Accounts screen says when the CLI login runs on one of those two.
- Signing in to a Claude account always opens Claude's page. With `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` in the daemon's environment, it signed in with that token.
- The Accounts screen warns about a Codex workload identity in the environment, which every Codex agent uses instead of its account. A Codex provider with its own stays on it.
- Signing an added account in with another login no longer leaves it running on that login, also when the sign-in is canceled while it's checked.
- Saving Azure or Bedrock settings while they change elsewhere no longer writes the old key back, and sends only what was edited in the form.
- The CLI login is enabled again, with that account's renewal date, when the added account that stood in for it is removed, also if it was signed out or CLI logins were hidden in between, and stays out of use while they're hidden. Showing CLI logins again also brings it back when that added account is signed out. An added account paused for the CLI login comes back when that signs in to another subscription or is hidden. When the default account is removed while the CLI login is out of use, the account in use instead of it becomes the default.
- When one of two entries that share a subscription signs out, the one paused for it takes its place. Whenever one takes over from the other, it gets that one's quota maximums, skipped models and typed renewal date if it has none. The renewal date also goes to the added account when someone else signs in to the CLI login. Once both are signed out, the first to sign in again is used.
- A Claude, Grok or Antigravity CLI login that a terminal sign-in, its first included, puts on an added account's subscription is paused, as for ChatGPT, instead of counting as a second account. When CLI logins are shown again, an added account that stays in use in place of one also takes over from it as the default.
- Two entries of one subscription stay paired when Claude Code starts to name their organization, and come apart when it names two.
- A CLI login on an API key no longer counts as its earlier subscription: it doesn't change that added account's plan, share or lift its limit, or keep it disabled or from being the default, also when the login goes back to the subscription. If it was paused, it stays so until no other subscription account is in use. For Claude that is a Console sign-in, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper`, an Anthropic profile or workload identity, or a cloud provider chosen in the environment.
- Automatic routing uses a CLI login on an API key only with **Use paid APIs as a last resort** on. It took it for a subscription, and its agents could spend another account's banked reset when the key was throttled. An agent that automatic routing put on a login leaves it once that switches to a key and a subscription has room.
- An Antigravity CLI login on a Gemini key, `AGY_ADC_AUTH` or a gateway counts as paid and no longer gets agents automatically. A Gemini key or Google credentials in the daemon's environment no longer hide the account of a Google sign-in that `agy` still uses.
- A login that goes from an API key to a token without a plan name (`CLAUDE_CODE_OAUTH_TOKEN`) counts as a subscription again.
- A Codex CLI login's agents move on when its API key runs out of quota. The card of a CLI login on an API key shows no usage, failed usage reading, Fast mode date, priority, weight or usage alert, and shows when its limit ends. Paseo's **Host → Usage** no longer lists an added one. A renewal date typed for its earlier subscription goes to the added account on that subscription.
- Adding a signed-in Claude folder whose sign-in is an API key is refused. It was added as a subscription.
- An Antigravity account whose sign-in Google refuses counts as signed out. Each check failed instead, and it kept getting agents.
- An account can't be removed while a conversation that can't move is recorded on it, also if that agent is closed. An account whose folder was lost during a move can be.
- Added Grok accounts ignore the daemon's `CURSOR_API_ENDPOINT`, and stay in use when a check of `cursor-agent` fails. `grok-<version> acp` counts as Grok.
- A Codex provider with its own `CODEX_ACCESS_TOKEN` stays on it.
- Bedrock accepts a host whose only AWS credential is a Bedrock API key, and the AWS European Sovereign Cloud region. An expired AWS SSO session stops a save, and signs the account out when a turn fails on it. A missing `aws` or `gcloud` command is named as such.
- Antigravity on Vertex no longer picks up the daemon's model gateway, and Claude on Vertex or Bedrock ignores regions per model set outside the account.
- Restoring an older registry no longer lets cleanup remove a signed-in ChatGPT account's folder.
- A proxy for the CLI login is no longer refused because of accounts that would not use it.
- Routing settings import can swap which account is disabled or the default, without listing the old default as refused, accepts identities with long base URLs, keeps a ChatGPT account's settings when the CLI login has the same identity but runs on an API key, leaves hidden CLI logins out of use, and doesn't disable the last subscription in favor of an account on an API key. Its output is JSON only, also when loading the registry logs something.
- A proxy password with a `%` that starts no escape works in Claude Code and Codex, and is sent as typed.
- `migrate` handles installs with Cursor accounts. A merged Cursor account's folder waits for its open sessions before cleanup.

Files on disk:

- Added accounts follow shared files that are symbolic links (dotfiles, Nix) to their new target. Links you made yourself stay.
- A proxy or key set in the app is no longer undone by an edit Claude Code saved in `settings.json` just before, and an edit saved at the same moment is kept.
- On macOS a terminal script no longer replaces one of yours whose name differs only in case.
- Moving an account's folder to another disk skips sockets and pipes in it. When neither copy holds a sign-in, the card says what to delete.
- `settings.json` keeps its permissions whatever the daemon's umask.
- An empty `settings.json` left by a power cut is made again.
- MCP servers removed from a project are removed from added accounts too.
- The CLI login keeps the proxy last set in the app while `~/.claude/settings.json` doesn't parse.
- An edit taken back in an added account's `settings.json` during a sync stays taken back.
- A damaged API usage ledger or `usage.json` is kept as `<name>.before-<time>` also when no snapshot can replace it. The next save destroyed the only copy.
- When an account can't be disabled because the others use an API key, the message says so. It said that they were at their limit.
- A damaged `azure.json`, `bedrock.json`, `.claude.json` or CLI login proxy file is read from the plugin's own newest copy, not from a `.before-` copy named by hand, and such copies no longer push the plugin's out.
- An Azure account starts when `~/.codex/config.toml` begins with a byte order mark.
- Saves on Windows no longer fail for a folder that can't be flushed there.
- The daemon log names accounts added by a sign-in or with a key, and added or changed Vertex AI accounts, as it does the others.
- Removing an account works when `homes/` is on another disk.
- A symlinked `.claude.json` stays a link.
- On Linux, a Grok account's `config.toml` follows yours again after an interrupted sync.
- Folders sync every 30 seconds as documented, not every other time.
- Homes are deleted from the trash after 7 days without a restart.
- `restore:drill` leaves out account homes, removes its copy when interrupted, and passes on hosts that never had a usage ledger, saved the CLI login's proxy only once, or hold no usage readings or ledger entries any more. It no longer passes a settings backup it couldn't read or a ledger that lost renewal dates and budgets, and ignores copies made by hand beside the plugin's.

Accounts screen and message box:

- An account's card stays in a filtered list while one of its forms is open or holds typed text.
- Saving an API, Vertex, Bedrock, budget or renewal form changes only what was edited in it, not what another client saved meanwhile.
- The Bedrock and Azure forms lock their credential choice and price rows while saving. An edit made then was lost.
- **Cancel**, **Back** and the Pi tabs are off while an account is being added, changed or removed. They closed the form, and the change went on. A form whose save outlasts Paseo's wait says so, and a refusal or warning that comes after the dialog was closed shows as a toast.
- A continuation or banked reset refused after its confirmation was closed says so in a toast, and a late answer no longer closes what is open by then or takes the focus from the message box.
- Using a banked reset says that the agent carries on only if a limit stopped it.
- A refused removal says why in a toast when its card is no longer shown.
- Saving **Skip models** turns its **Save** off also when the list reads the same.
- A first renewal date or budget closes its form once saved, also with the details hidden by then.
- The pace of a plan without a 5-hour limit says so instead of waiting for a reading, and shows no bar for it.
- Limit notes suggest a banked reset only for Claude and ChatGPT.
- Countdowns and the age of readings update every minute.
- The **Account** control counts a window that has reset as empty, and a timeline note drops a reset time that has passed.
- Only a full window reads 100%, and any room left shows at least 1%.
- **Next actions** goes by an account's own maximum and leaves out past billing dates.
- The API price form refuses a price without a model and two rows for one model.
- **Fast mode** refuses a past date, and its date can be saved again after a time zone change.
- A fork that outlasts Paseo's wait says it is still continuing instead of failing.
- Antigravity cards with a gateway show its key, address and proxy.
- The **Remove** dialog says that the folder stays in the trash for 7 days.

### Security

- **Share MCP sign-ins** no longer leaves copies of `.credentials.json`, which hold refresh tokens. Delete existing `.credentials.json.before-*` files in Claude homes and `~/.claude` by hand.
- Errors and logs, a CLI's own error output included, hide proxy user names that stand alone, which can be tokens, and whole proxy passwords that hold an `@`, `/`, quote or space.

### Compatibility

- Minimum Paseo is still 0.21.1.

## [2.28.0] - 2026-12-22

### Changed

- Usage alerts also fire when an account goes straight to its limit, name the time zone and skip hidden CLI logins.
- Saving a signed-out Bedrock account checks AWS again even when nothing changed, for example after `aws sso login`.
- The routing-settings export leaves out accounts that share a sign-in and prints how many, instead of failing.
- Command-line scripts share one argument parser, so `--help`, unknown options and exit codes behave the same in each.
- A Bedrock account can start sharing the default sessions folder after creation, from its card's link button.

### Removed

- Workarounds for Paseo before 0.21.1, which the plugin already required: reloading agents through the `paseo` CLI, reading Bedrock errors from completed turns, and hiding the account button without agent metadata.

### Fixed

Switching and routing:

- Keep the account picked while an agent's session is still opening.
- Read the saved preferences before starting or routing, so automatic switching that is turned off stays off after a restart.
- Stop moving idle agents, and stop reloading agents, once their account has room again or the plugin stops.
- Don't fork a stopped agent to another provider after it was archived or used again, and don't continue one by hand while it waits for permission or has a queued turn.
- Continue the agent after a banked reset when Paseo delivers the end of its turn twice.
- Keep a waiting move when its agent reopens during the check for ended sessions.
- Retry a Codex hand-off whose first attempt failed, also when the agent was renamed since. Titles no longer stack "(continued …)".
- Read a limit notice within a minute of the reset it names as that reset. It kept the account limited for another day.
- Read dated Codex resets such as "Sep 29th, 2026 3:45 PM". A Codex limit on one model no longer takes out the whole account.
- Leave Claude provider entries for AWS, Google Cloud and Mantle endpoints on their own sign-in.

Accounts and usage:

- A new key or region clears the old one's limit, for Anthropic, OpenAI, Azure and Bedrock accounts.
- Bedrock accounts accept a proxy, and one sharing the default sessions folder can stop.
- Count what subagents use in Bedrock totals. Don't charge a Codex thread's lifetime tokens again when it resumes after two months.
- Bring a CLI login back when the last account standing in for it is removed, or when it signs in to another subscription than the one it was paused for.
- Refuse an unknown Bedrock model field instead of clearing every model override.
- Send each usage alert once per window although providers shift its reset time by a few minutes, and keep the record when sending or saving fails.
- Save Pi's own key or proxy before Pi has ever run, and with a base URL stored with a trailing slash.
- Use `NO_PROXY` when `no_proxy` is blank.

Files on disk:

- Keep a new proxy or key when a settings sync stops halfway.
- Rewrite `.claude.json` only when it changed, so its five kept copies stay useful.
- Remove Grok hooks and trusted folders from added accounts once they are gone from `~/.grok`.
- Copy large files whole and flush them before a home moved to another disk loses its original.
- Don't bring back the home of an account removed during a sync. Refuse line breaks in a homes folder.

Accounts screen:

- A sign-in keeps showing its result after the host forgets it, and a failed one offers **Change proxy**.
- Add, key and rename forms lock until the host answers and save once. Going back during an add no longer replaces the next form.
- Show why a per-account usage alert couldn't be saved. A finished action no longer clears another action's progress on the same card.
- Fast mode's end date follows your time zone in the button's label. Usage read slightly ahead of the device clock counts as fresh.

### Security

- Never link the CLI login's kept `.credentials.json` copies into added accounts, where a damaged file could be restored as the wrong sign-in.
- Remove secrets inside JSON text, and xAI, GitHub and temporary AWS keys, from logs and errors. A broken Pi `auth.json` is no longer quoted in the error.
- Limit how far the redaction patterns search. They could stall the plugin for seconds on long unbroken output.

### Compatibility notes

- The formats of `subscriptions.state` (`StateViewSchema.version: 1`), the `zerosub-switch` timeline row (`SWITCH_ROW_VERSION: 1`) and the account registry haven't changed. Minimum Paseo is still 0.21.1 (`>=0.21.1` in `paseo-plugin.json`).

## [2.27.0] - 2026-12-21

### Added

- Show Antigravity's consumer tier when the CLI reports it. Read subscription plans and billing again on sign-in, on a manual refresh and during regular checks.
- Antigravity gateway API accounts, with the base URL of a gateway compatible with Gemini, an API key and an optional proxy, kept in the account's `gateway.json` (`0600`). A remote gateway needs `https://`. A gateway set as the default comes before balancing new agents ([docs](docs/api-accounts.md#antigravity-gateway-accounts)).
- Copy account routing settings to another host without secrets: `bun run routing:settings -- export`, then `import` to preview and `import --apply` to update matching accounts. See [Backup and restore](docs/backup-restore.md#copy-routing-settings-to-another-host).
- A usage history for each window. Account cards forecast the limit from the recent pace (`%/h`), and the account view model has `burnPerHour` and `runsOutAt`.
- Notify once per usage window when an account reaches its alert level (85% by default, set per host and per account, or off), and once when a banked reset expires within a day or a renewal is tomorrow. Sent alerts are kept in `data/alerts.json`, so a restart doesn't repeat them.
- Show an estimated Claude renewal date on cards without one you entered and in **Plan → Next actions**. It comes from the profile that the plugin reads already. A date you enter takes precedence.
- Read ChatGPT and Grok renewal dates, the plan at renewal or a cancellation, and ChatGPT's monthly list price from the providers' billing endpoints with each account's own sign-in, and show them on the card. For Grok Build logins (unified binary), the end of the billing cycle comes from the plan info of `api2.cursor.sh`, which the binary itself calls.

### Changed

- The client's raw size budget went up to 439,500 bytes (439,411 measured) for the billing data, with gzip at 95,500.
- **Breaking: Cursor accounts are Grok accounts.** grok 2.0 installs `cursor-agent`, `agent` and `grok` as one binary (`--version` reports `[unified]`) with its login in `GROK_HOME`. The `cursor` family is gone from the registry, from the inputs of `subscriptions.*` RPCs and from `subscriptions.state`. When the registry loads, the Cursor CLI login becomes part of Grok's, and an added Cursor account part of the Grok account with the same user and team. That account keeps its settings and takes priority, weight, quota maximums and plan only where it has none. Any other Cursor account becomes a signed-out Grok account with a new home, and its card asks for a Grok sign-in. Old Cursor homes are cleaned up. Saved timeline rows and the tile order read `cursor` as `grok`.
- A Grok usage report (`grok usage --json`) of a full week limits the account until its reset, so new Grok agents go to another Grok account with room. Existing Grok conversations stay on their account.
- A provider that runs `cursor-agent`, `agent` or `grok` with `acp` (Paseo's `cursor` catalog entry) counts as Grok once `--version` reports `[unified]`, so its sessions get the chosen account's `GROK_HOME` and `GROK_AUTH_PATH`.
- The client's gzip budget went up to 96,600 bytes (96,543 measured, and 441,193 raw stays under 441,200) for reading saved Cursor timeline rows and tile order as Grok's.
- A refused account removal stays in the **Remove** dialog, which lists up to 10 conversations that prevent it, each on a line with its title (or as untitled) and agent ID.

### Fixed

- Recover the registry, ledger and usage readings in one separate process, and check the restored counts on disk.
- Notice a Claude downgrade when the profile leaves out the plan's name. Drop old quota readings when the plan changes, and keep the limits you set, reset claims and limits reported by turns.
- Match billing to the current workspace or sign-in. Tell plan changes and cancellations from renewals on cards and in reminders. A renewal date you enter replaces the provider's date and note.
- Recognize refusals at a monthly spend limit that arrive as HTTP 429 errors.
- Stop paging through every archived agent at each cleanup and at startup. The plugin lists only open agents and looks up the other recorded ones by ID, at most 200 at a time, and each at most once a day while Paseo still has it.

### Security

- Added Cursor accounts weren't kept apart with grok 2.0's unified binary. It ignores their `XDG_CONFIG_HOME`, so their status and sessions used the daemon's login in `~/.grok/auth.json`. The change to Grok accounts above fixes this. Added Grok accounts also blank `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN` and `CURSOR_CONFIG_DIR`.

### Compatibility notes

- Minimum Paseo is still 0.21.1. Desktop and mobile clients need 0.20.2 or newer.

## [2.26.0] - 2026-12-16

### Fixed

- Prevent accidental paid defaults and outdated routing after a login is disabled or a one-time pick is canceled. Editing prices keeps the provider's refusals.
- Wait for the last full account-wide window, skip expired resets and check the automatic reset setting again before spending one. A live usage refresh can settle a reset whose reply was lost after ten minutes.
- Update semver to 7.8.6 and check version-specific overrides during installs.

### Compatibility notes

- Minimum Paseo is still 0.21.1. Desktop and mobile clients need 0.20.2 or newer.

## [2.25.0] - 2026-12-13

### Added

- Drag account tiles to reorder them without changing routing priority.
- Connect a Vertex AI service account for Claude, Antigravity or Pi. You can also use it for Vertex models in OpenCode.

### Fixed

- Fix `Invalid URL` when Paseo loads the server bundle during installation.
- Protect active and queued turns when an account changes. Ignore limits that arrive late, after a login or project has changed.
- Check model limits before spending a banked reset. Keep credit and reset details when a refresh fails.
- Keep provider credentials, proxies and custom account homes apart when you switch or edit accounts.
- Keep usage totals and migration progress when a write is interrupted.

### Compatibility notes

- Minimum Paseo is still 0.21.1. Desktop and mobile clients from 0.20.2 can see the plugin again.

## [2.24.0] - 2026-12-13

### Fixed

- Flush registry snapshots to disk, and test the recovery of settings in the restore drill.
- Update the environment of Pi terminal scripts in one step with proxy edits.
- Remove identity IDs and repeated secrets from CLI errors. Report failures during IP address checks, locking and cleanup.
- Fetch the full Git history in CI so that the history guard can check the parent commit.

### Changed

- Remove duplicate strings from the client bundle, and require new dependencies to be at least seven days old.

### Compatibility notes

- Minimum Paseo is still 0.21.1.

## [2.23.0] - 2026-12-13

These are the changes since the 2.22.0 entry (`4be4334`). No RPC was renamed or removed, and no stable field of `subscriptions.state` or the timeline row changed its meaning, so `StateViewSchema` and `SWITCH_ROW_VERSION` stay at version 1. The first section lists inputs that were accepted before and are now refused or dropped. They are breaking for a setup that relies on them.

### Breaking changes

- **A budget needs a named time zone.** For a budget plan, `subscriptions.plan` rejects a fixed offset (`+02:00`) or an unknown zone. Use an IANA name such as `Europe/Berlin` or `UTC`. Before, any text that wasn't empty was accepted. (`c18d643`)
- **Usage readings out of range are dropped.** A provider's usage window with a `usedPercent` below 0 or above 100 no longer appears in `subscriptions.state`, and `AccountViewSchema.usedPercent` accepts only 0 to 100. Before, a window at 250% was shown and parsed. Now it is left out. (`4ae7576`, `5b053d2`)
- **Duplicate accounts in a damaged registry are dropped.** When the stored registry has two accounts with the same ID or the same home, the plugin keeps the first. Before, it kept both, and lookups found only one. It also drops references to accounts it didn't keep: agent bindings, live sessions, home moves, paused CLI logins, the default of a family (reset to none) and next-agent picks (`cc18b5a`). `limitKind`, `limitedAt` and `limitSource` are cleared on load when `limitedUntil` is missing or can't be parsed. (`4811d8e`, `2ff0e4c`, `cc18b5a`)
- **Invalid numbers in usage data are refused or dropped.** Besides `usedPercent` above, these values had no limits before: a window's `minutes` must be finite and positive, a reset's `available` an integer of 0 or more, a credit `balance` and extra usage's `spend` and `limit` finite and not negative, token counts finite and not negative, an API `month` in the form `YYYY-MM`, and `uncounted` an integer of 0 or more (`cc18b5a`). A reading with a negative balance or a fractional reset count, which older versions showed, no longer parses in that field.
- **Account labels and Bedrock regions refuse invisible format characters**, in addition to the control characters refused since 2.22.0. `hasControlCharacter`, which checks labels in rename, `…api.add`, `…azure.add` and `…bedrock.add` and the Bedrock region, also rejects C1 and bidi controls, zero-width spaces, BOM and word joiner, and the soft hyphen. Zero-width joiners and non-joiners between letters still pass. A label pasted with such a character is now refused instead of stored. (`52587dc`)
- **A pinned agent is refused before any background work stops.** For an agent that the user pinned, `subscriptions.agents.move_before_limit` with `stopBackgroundWork: true` returns `refused` with `user_pinned` and stops nothing. Before, it checked the pin only after it had stopped background jobs. (`718a034`)
- **Settings that can't be read stop a change.** Setting a proxy or an API base URL or key now throws (`… settings couldn't be read, so its proxy couldn't be checked`) when the account's settings file can't be read. Before, it went on without having checked the proxy. The same applies to giving the CLI login a new proxy. (`13e015c`)
- **Cursor and Antigravity sign-in URLs with credentials in them are refused**, in addition to the hosts refused since 2.22.0. A URL on an allowed host that carries user info (`https://accounts.google.com@evil…`) no longer appears as a sign-in link. (`20b4a4e`, `a5affca`)
- **`SOURCE_DATE_EPOCH` must be a number if it is set.** `bun run sbom` and the fuzz tests now exit with 1 for any other value. Before, they ignored it. (`e39e446`)
- **Saved preferences with an unknown key are refused.** The preferences schema is now strict (`z.strictObject`). A settings file with a key that the plugin no longer defines fails validation. Before, the key was ignored and defaults applied. (`6d7ab53`)
- **A finished or unknown sign-in can't be canceled or given a code.** `subscriptions.login.code` and `subscriptions.login.cancel` throw `That sign-in is no longer available.` for a `loginId` that is finished or missing. Before, canceling one returned its canceled view or `null`. (`7c749a4`)
- **The registry refuses references to missing accounts.** A stored default, next-agent pick, paused CLI login or home move that names an account the registry doesn't have, or an account with an empty ID, fails `StoredStateSchema`. The plugin then recovers what it can or restores a snapshot. Before, such a registry loaded as it was, and routing followed it. (`03d65a7`)
- **Proxies and base URLs you type refuse `..` and control characters.** `normalizeProxy` (`server/runtime/proxy.ts`) rejects a proxy with white space or C0 or DEL control characters. `normalizeBaseUrl` (`server/storage/homes.ts`) rejects a base URL whose path has a `..` segment or `%2e`, or that ends in a bare `?` or `#`, which the WHATWG parser would drop. Before, both were accepted and rewritten, and a stored base URL with `..` could lead out of its path when Pi added request paths to it. Enter such a proxy or base URL again without those characters. (`4223915`)
- **Paths through symbolic links are refused for imports and homes.** Importing a provider's CLI home, or checking a stored home path, refuses a path whose real path differs from what you typed. Before, the link was followed. Use the real path. (`1558bb7`)
- **Model limits apply to `allowLimited` pins and on reload.** `subscriptions.agents.account` with `allowLimited: true` no longer overrides an account's limit for one model. The pin is refused, and a stored pin that no longer fits is dropped when the registry loads. Reloading an account checks the model's limit again and refuses when it is exceeded. Before, `allowLimited: true` lifted the model limit. Now it lifts only the provider's limits on the whole account. (`2e43068`)
- **`pausedFor` must name an account that was kept.** A stored account whose `pausedFor` names a missing account, or itself, fails registry validation. The recovery then clears the reference. Before, such a registry loaded as it was. (`1f827de`)
- **Sign-in processes have a time limit, and their errors are shown.** Before, a provider's sign-in could hang or fail without a message. (`979988d`)
- **`restore:drill --keep` prints the kept path to stderr** instead of stdout, as the other commands do. Only the report goes to stdout. A script that reads the path from stdout has to read stderr. (`72344f3`)
- **Every `subscriptions.*` RPC input refuses undeclared fields.** All inputs in `shared/rpc.ts`, `shared/planning.ts` and `server/rpc-move.ts` are `z.strictObject`. A request with a field that the RPC doesn't declare (for example `kind`, `home` or `signedIn` on an account update) is refused. Before, the field was dropped without a message. Remove undeclared fields from callers. Declared fields haven't changed. (`4da3891`)
- **Direct requests to providers refuse redirects.** `cappedFetch` (`server/runtime/proxy.ts`) uses `redirect: "error"` without a proxy, so a 3xx fails instead of sending credential headers or a POST body to a new host. Requests through a proxy already returned a 3xx unchanged. A provider endpoint that redirects now causes an error. (`b062be3`)
- **A stored Bedrock profile name that looks like a flag is refused when it is read.** `readBedrockAccount` (`server/providers/bedrock.ts`) and the generated Bedrock settings reject a `profile` that doesn't match `^[\w.+@=,-]{1,128}$` (for example `--endpoint-url=…`) with `names no usable profile`. Before, a later `aws` call received it as a flag. Enter the profile again without such characters. (`0530fd8`)
- **A registry or ledger damaged from outside is no longer overwritten.** When `state.json` or the API usage ledger was changed by something else while the plugin runs, and can't be parsed or isn't valid, writes in `StateStore.update` and `ApiUsageStore` throw (`changed externally … refusing to overwrite it`). Before, the plugin wrote its older copy over it. At startup, a damaged file is still recovered or restored. (`70dd193`)
- **Uninstalling deletes the plugin's `bin/` folder too.** The steps in `docs/privacy.md` remove `$PASEO_HOME/paseo-subscriptions/bin` (copies of Claude scripts that point to deleted homes) with `data/`. Delete the backup from before a migration, beside `data/`, by hand. Before, only `data/` was removed. (`e691250`)

### Changed

- A stored file that can't be read is no longer taken for empty or missing. Read failures other than ENOENT are logged or thrown, failed usage saves are tried again, and only the newest 5 copies of a damaged registry are kept. (`017213b`, `969afd0`)
- The previous copy of an account's secret file is kept before a rewrite, proxy passwords are masked in error texts, and proxy tunnels have limits. (`b11079a`, `c968095`, `4720642`)
- `bun run migrate --resume` uses an existing snapshot with the same state instead of failing. (`5e3a8bf`)
- A hand-off can be repeated exactly from a fixed time with seeded IDs, nested hand-off wrappers have a limit, and a turn-ended hook that arrives twice is handled once. (`035edf9`, `20b4a4e`, `949c799`)
- Stored account and sign-in IDs come from the same seeded source as those of hand-offs (still 12 hex characters in production), so one seed repeats a whole run byte for byte.
- `bun run sbom` parses its arguments strictly (`--help` and `--version`, `--out=` and `-o`, no duplicates or paths that start with a dash, exit code 2 for wrong usage) and counts each package in the lockfile once. `bun run guard:context --history` also accepts `--history=<base>` and ignores a leftover `--`. Scripts that relied on the loose arguments of `sbom` need the strict form. (`f70bf8d`, `899537f`, `d6da1d2`)
- `.nvmrc` and `engines.node` pin Node `22.20.0` exactly instead of `22` and `>=22`. The engine check refuses another 22.x patch. (`41065fd`, `8538a44`)
- A provider's impossible time reads as unknown. `parseProviderTime` rejects dates that don't exist (February 30, April 31) and time fields out of range. Before, `Date.parse` moved them into the next month or day. Cooldown messages name the time in UTC. (`d5a9c0b`)
- Changes to sign-ins and credentials are written to the daemon log (proxy, Azure, Bedrock and API settings, with key hints only), and a finished sign-in refuses further codes or cancellation. (`7c749a4`, `c58a6f4`)
- Text is normalized before it becomes part of an identity or the ledger. Bedrock regions can be typed in any case, Codex account emails are trimmed, model names in API usage are NFC-normalized, and the ellipsis of a shortened hand-off counts toward its length. (`c82b9e8`)
- Duplicate counted-message IDs and uncounted-turn keys in a damaged ledger are loaded once. Errors when removing an old lock, listing background work or reading from a provider are now logged. (`03d65a7`, `f7f7595`)
- `GROK_AUTH_PATH` and `CODEX_SQLITE_HOME` (blank means unset) are both read in `server/storage/paths.ts`, and Claude's credential store follows `CLAUDE_CONFIG_DIR` when `CLAUDE_SECURESTORAGE_CONFIG_DIR` is unset. (`6d7ab53`)
- `bun run sbom` records the license of each version of a component, so a new `sbom.cdx.json` has corrected licenses, and freezes its list before writing it. (`dc19ee1`)
- A quota ceiling holds past a reset until a new reading arrives. Before, the clock alone made the account available again. (`c81407e`)
- The text of a hand-off can no longer pretend to be another speaker, and creating the agent for one uses the new agent's ID as its key. (`886a9f5`, `6461ecd`)
- Large amounts and counts stay exact, identities are NFC-normalized and punycode-folded, and units of time stamps and deadlines are checked. (`b1d9c61`, `32e0fa7`, `44a1037`, `fae7d81`)
- Time stamps in the names of snapshots and kept copies, and those of recovery holds, come from a replaceable clock, so a run repeated from a fixed time names them the same. Production still uses the real clock. (`9e13482`)
- Organization, workspace, user and team IDs are folded like emails before the stored identity is built, and names of Antigravity usage groups are NFC-normalized before the window ID is made. Another spelling can no longer add the same account twice or avoid a quota ceiling. (`c63c6b8`)
- A home whose cleanup failed is kept, as if an agent were using it. A proxy change is refused when the API or proxy settings it depends on can't be read. A hand-off whose sending failed is logged and stays reserved, and failing to remove old Pi backups is logged and stops nothing. (`b8db691`, `f08cafb`)
- The installed package includes the restore drill (`scripts/restore-drill.mjs`, through `files` in `package.json`), so you can run `bun run restore:drill` against the live data directory. (`e691250`)
- Failures and start errors of Cursor and Grok sign-ins no longer show emails, secrets or the home directory in the app or the log. (`b062be3`)

### Fixed

- Keep the client within its size budget by reusing the UTC deadline.
- Prevent an old reset claim from spending a second reset.
- Keep the details of CLI errors, and update the checkout and runtime setup steps in CI.
- `scripts/package.test.ts` fails if a direct dependency or an override isn't pinned exactly (a range, a tag or a source outside the registry) or if a package other than `esbuild` may run an install script. CI runs `bun audit` and fails on any vulnerable package at any severity. The known moderate `glob` advisory (GHSA-c6wh-w8c3-cv3g, a transitive development dependency through react-native codegen) is fixed by an exact override to `glob` 14.0.9 instead of an exception. CI also generates the CycloneDX SBOM (`sbom.cdx.json`), and `bunfig.toml` pins the npm registry. The lockfile test fails if a package loses its sha512 hash or comes from outside the registry.
- A spent banked reset is stored (`lastResetAt` on the account), so a restart shortly after a reset can't spend a second credit. The field is optional. Registries from before don't have it, and older versions load registries with it because they drop unknown fields. (`a73a765`)
- Loading and paging that overlap no longer overwrite newer state. Child processes are killed on timeout and cancel. Reset claims and notes about uncounted turns can be retried safely. An infinite Codex credit balance no longer counts as credit. (`f9ae434`, `765b9f9`, `5e3a8bf`, `28f5e16`)
- Correct the reset day, the zone of a `Retry-After` date without one (GMT), billing time zones, text with a BOM, NFC or combined characters, and the limits of per-turn digests and their cleanup. (`c18d643`, `fb27f7f`, `b975b96`)
- The claim for a banked reset (`pendingReset` on the account) is stored before the provider is called, so a retry after a restart uses the same ID instead of spending a second credit. It is cleared once the provider gives a definite answer. The field is optional, and older versions drop it. (`d92254d`)
- An agent with history is no longer reported as movable when the plugin has no adapter for its provider. The preferences schema and the settings screen share the list of providers for the backup model (`MODEL_FALLBACK_FAMILIES`). (`be755d2`)
- Account emails and home user names are removed from log and CLI error texts, and proxies in the providers' CLI errors are masked. (`1fe0169`)
- A retry after a restart uses the stored claim ID of a banked reset. The service stores it under `family|accountId`, which never matched the Claude adapter's `organization|grant`, so a retry made a new `request_id` and spent a second credit. (`973c8bf`)

### Compatibility notes

- 2.23.0 reads data written by 2.22.0 and the other way around, except for what the recovery of a damaged registry drops (see above). Minimum Paseo is still 0.21.1.

## [2.22.0] - 2026-12-13

### Breaking changes

- **A quota maximum refuses every placement, with or without automatic switching.** Pinning an agent, setting a default or using a next-agent pick on an account at its quota maximum (`quotaCeilings`) fails with `… reached its quota maximum. Raise it in Accounts or pick another account.` Before, with `autoSwitch: false`, all three worked. `allowLimited: true` still doesn't lift the maximum. A new agent that names such an account (through `subscriptions.account` metadata or a next-agent pick) is routed normally instead. Raise the maximum in Accounts or pick another account. (`1d8f319`)
- **The migration's recovery file has moved.** `scripts/migrate.ts` writes the registry from before the migration to `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json` (beside the plugin's folder, so uninstalling doesn't delete it) instead of `$PASEO_HOME/paseo-subscriptions/pre-migration-state.json`. A migration run by 2.21.0 or earlier left its file at the old path. Read it there. A new migration refuses to start if either file exists. (`5b940f5`)
- **The output of `bun run migrate` and `bun run guard:context` is strict.** On success, stdout has exactly one JSON object. Diagnostics go to stderr. An unknown or repeated argument exits with 2 and prints the usage to stderr, and a failure exits with 1. `--help` and `--version` print the script's name and the version in `package.json` to stdout and exit with 0, without touching Paseo or the filesystem. A script that parses the old text has to parse the JSON object. (`1c5cad6`)
- **Account labels and Bedrock regions reject control characters.** The `subscriptions.accounts.rename`, `…api.add`, `…azure.add` and `…bedrock.add` RPCs reject a label with a C0 control character or DEL, and Bedrock's `region` rejects them too. Labels are NFC-normalized before the limit of 40 characters applies, so the NFD and NFC spellings are one label. (`47cc4c8`, `c443673`)
- **Sign-in URLs must be on the provider's hosts.** A sign-in link from a provider's CLI must be an `https:` URL on a host of that provider (Claude, Codex/OpenAI, Grok) without credentials in it. Links to any other host, those that only look similar included, are ignored and no longer shown. (`c443673`)

No RPC was renamed or removed in this release, and no stable field of `subscriptions.state` or the timeline row changed its meaning, so `StateViewSchema` and `SWITCH_ROW_VERSION` stay at version 1.

### Added

- This changelog and a check that versions agree (`bun run release:check`). It fails when `package.json`, `SECURITY.md`, this file and the `v<version>` tag disagree. CI runs Biome, the type check and the tests on pushes and pull requests.
- A threat model (`docs/THREAT_MODEL.md`) and a security policy (`SECURITY.md`) with supported versions, reporting and security claims that were checked.
- An SBOM generator (`bun run sbom`), which makes a reproducible CycloneDX list from `bun.lock`.
- Removed account homes stay in `data/trash/` for a week before they are deleted, and usage files are backed up before a rewrite. To undo a removal, move the folder back from `data/trash/`.
- `DEFAULT_PREFERENCES` comes from the preferences schema, so the defaults always pass validation.

### Changed

- The toolchain is pinned: `packageManager: bun@1.4.5`, `engines.bun: 1.4.5`, `engines.node: >=22`. Development dependencies have exact versions, and `zod` moved to `dependencies`. The engine check refuses to install with another Bun than 1.4.5 or with Node before 22.
- Weekly averages include disabled accounts. Two entries of one subscription keep the same limits. Quoted history no longer closes a block of a hand-off prompt.
- Several loops of file and network requests run in parallel, caches have limits, and a test checks the client bundle's size.

### Fixed

- An old write that finishes late no longer brings back a deleted usage reading, and an error while reading the usage ledger no longer discards it.
- A next-agent pick survives a temporary error. A model named `__proto__` is counted as a model. Token units are correct.
- A failed sign-in reports how the CLI exited instead of hanging, and forms have hints and say when they are saved.
- Shortening a text never splits a surrogate pair or combined character, and labels are stored NFC-normalized.

### Compatibility notes

- `subscriptions.state` (`StateViewSchema.version: 1`) and the `zerosub-switch` timeline row (`SWITCH_ROW_VERSION: 1`) haven't changed. A response without `version`, from before 1.31.0, still counts as version 1.
- 2.22.0 reads data written by 2.21.0 and the other way around, except for the place of the migration's recovery file (see above). Minimum Paseo is still 0.21.1 (`>=0.21.1` in `paseo-plugin.json`).
