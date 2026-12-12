# Paseo Subscriptions

Use multiple Claude, ChatGPT (Codex), Antigravity, Grok and Cursor accounts in [Paseo](https://paseo.sh) without switching CLI logins. Run Pi agents on multiple Anthropic API keys, each with its own proxy.

![Accounts with sample usage and reset times](images/dashboard.png)

[Dark mode](images/dashboard-dark.png) · [Phone layout](images/dashboard-compact.png)

- **Add accounts in the app.** Under Claude or ChatGPT, select **Add** and sign in from any device, including a phone. Once installed, sign-in needs no terminal, environment variables or config files.
- **Existing CLI logins appear automatically.**
- **Pick an account per agent.** The message box's account button shows and switches each Claude or Codex agent's account. Paseo 0.16+ also offers an **Account** control inside the message box, before the first message, to pick a new agent's account.
- **Automatic failover.** At a 5-hour or weekly limit, the agent moves to the account with the most room and continues. New agents skip exhausted accounts. Provider limits on model-specific windows (**Weekly · Fable**, **Weekly · Opus**, etc.) block only that model.
- **Live usage.** Each account shows 5-hour and weekly usage, reset times and any ChatGPT credits or Claude extra usage. Busy Claude accounts refresh about every three minutes. Other busy accounts refresh about every minute and after each turn. Limits appear immediately.
- **Banked resets.** Spend available resets from the account card or the agent's account button.
- **Temporary Codex Fast mode.** Set an end date on the ChatGPT account whose agents should use Fast after a reset. See [Codex Fast mode](#codex-fast-mode).
- **Pause an account.** Disabling it moves its agents to other accounts. Enabling it brings them back.
- **Several hosts.** Accounts are per host. The Accounts screen identifies the host.
- **Optional cross-provider forks.** When all Claude or ChatGPT accounts are exhausted, a stopped chat can continue in a new agent on the other provider. Claude chats can also continue on the host's OpenCode.
- **Grok accounts.** Add Grok (SuperGrok, X Premium+) logins and choose one per new Grok agent. See [Grok accounts](#grok-accounts).
- **Cursor accounts.** Add Cursor logins and choose one per new `cursor-agent` agent (currently Linux only). See [Cursor accounts](#cursor-accounts).
- **Antigravity accounts.** Add Google logins on Linux and switch conversations between them. See [Antigravity accounts](#antigravity-accounts).
- **Paid API accounts.** Under ChatGPT (Codex), add an [OpenAI API key](#openai-api-key-accounts) or [Azure OpenAI](#azure-openai-accounts) key. Under Claude, add [Claude Code on Amazon Bedrock](#aws-bedrock-accounts) using host AWS credentials, a profile or an access key. Choose one per agent or make it the default. Automatic fallback requires opting in and exhausting every subscription of that provider, after any enabled banked reset. Agents return when a subscription has room.
- **Pi accounts.** Add Anthropic API keys for Paseo's Pi agents, each with an optional base URL and its own proxy, and pick one per Pi agent. See [Pi accounts](#pi-accounts).
- **Shared environment.** Accounts share settings, skills, plugins, MCP servers, `CLAUDE.md`/`AGENTS.md` and conversation history.

## Planning and usage

Banked totals include Fable-only resets, shown in parentheses. Use those in Claude Settings → Usage.

Drag a quota slider on an account card or use the arrow keys to set **Max** for that window. At or above any custom maximum, even a model-specific one, the whole account shows **Limit reached**. With automatic switching on, eligible agents move to another available account. Set **Max** to 100% to remove that cap. Provider limits still apply.

Quota bars turn amber at 70% used and red at 90% when theme contrast allows. Each provider averages the highest weekly reading per signed-in subscription, including disabled accounts and excluding cached or failed readings.

Expand a subscription card to set its **Renewal date** and flag an estimate. **Next actions** lists upcoming renewals, banked resets expiring within seven days, usage windows with room in their final day and budgets at 80% or more. Reminders leave plans unchanged.

For Claude or Codex API accounts, **Budget and billing cycle** accepts a monthly USD allowance, local rollover day and time, IANA time zone and per-million token rates (zero for unused token types). The rollover day is capped at the end of shorter months. Rates apply across models to future measured turns on this host, starting at setup. Cards estimate the budget left. Missing readings can understate spend. **Check provider credits** opens billing for direct OpenAI and Anthropic accounts. Alerts are informational. Azure and Bedrock retain separate model-specific calendar-month estimates.

**Discover Vertex AI models** uses the daemon's active Google Cloud CLI login and endpoint-listing permission to list deployed models and traffic shares by project and region. It is read-only, excludes undeployed publisher models and makes no inference requests.

## Install

- Paseo 0.21.1 or later, with plugins enabled (**Settings → Plugins → Enable plugins**).
- Install the CLI and enable its provider on the daemon host. Use the `claude` or `codex` already used by Paseo. See [Pi](#pi-accounts), [Grok](#grok-accounts), [Cursor](#cursor-accounts) and [Antigravity](#antigravity-accounts) for provider requirements.

Install from GitHub with `paseo plugin install git:maci0/paseo-subscriptions`.

Paseo Subscriptions builds on Kapybara's MIT-licensed [ZeroSub](https://github.com/kapybara-org/zerosub), retaining its `zerosub` runtime ID, RPC names and data directory for existing accounts. Use one installation per host.

## Use it

1. Open **Paseo Subscriptions** in the sidebar to see your existing Claude Code and Codex logins.
2. Under Claude or ChatGPT (Codex), select **Add**, choose the subscription and select **Copy link**. Signing in through a private window preserves your claude.ai or chatgpt.com sign-in. **Open in browser** uses your default browser.
   - A browser on the host completes sign-in automatically.
   - Elsewhere, choose **Use a code instead**. For Claude, paste the code shown after sign-in. For ChatGPT, enter the Paseo code on the page. Phones and hosts without desktops (servers, containers, daemons started over SSH) default to code sign-in.
   - Members of one ChatGPT Team or Business workspace can each be added. Email distinguishes them. If Codex omits it, the plugin refuses to add a second account from that workspace or sign a member back in.
3. Choose which account agents use:
   - **Make default** applies to new agents and agents following the default. Open Claude agents switch immediately or after their busy turn.
     - To keep open agents on their current accounts, turn off **Move open agents when the default changes** (Accounts → **Account settings → Setup** or **Settings → Plugins → zerosub → Paseo Subscriptions preferences**, below "plugin preferences"). Open agents following the default stay pinned across reopens unless the account is signed out, disabled or limited. New and currently closed agents use the new default.
     - These agents still switch at a limit. To adopt the new default, select **Follow default** from the account button or enter `/account default`.
   - **The account button in an agent's message box** moves that agent. Its tooltip and phone menu heading show provider and account (e.g. `Claude account: work`) to distinguish matching names. During a move it shows both accounts (e.g. `personal → work`). The agent uses the first until reopening. The tooltip gives the timing (idle, turn end, background work ends or next session start). Reload failures appear on the button with the reason and in the timeline.
   - With automatic switching on, selecting a limited account is refused because the agent would switch away. Choose another account or click **Mark as available again** if it has room. A provider's model-specific limit (e.g. **Weekly · Fable**) blocks only agents on that model, with an explanatory message.
   - **`/account work`** in the message box, or `/account default` to follow the default again.
   - **⌘K → "Make … the default"**.
   - **Disable for now** (card pause button) keeps the account signed in and stops routing to it. Agents move immediately or after their busy turn and return on **Enable**. Existing ChatGPT conversations stay because they cannot change accounts. The provider's last usable account cannot be disabled.
4. Open **Accounts → Account settings → Limits**. Keep **Automatic switching** on to switch at limits. **Paid fallback** is separate and off by default.
   - Only the CLIs' own limit notices trigger a switch. That covers Claude Code's "You've hit your 5-hour limit · resets 3pm" ("session limit" before Claude Code 2.1.312) and Codex's "You’ve hit your usage limit…". Claude Code's per-model notices ("You've hit your Fable limit", "You've reached your Fable 5.2 limit") are read too, but they limit that model only: the agent moves to an account that can run its model, idle agents on other models stay where they are, and the account stays available for every other model until the model's window resets.
   - Since Paseo 0.13, plugins receive no completed turn. Paseo Subscriptions reads it from the agent's timeline and records the switch outcome there.
   - **Keep going after a switch** sends the follow-up unless you've written to or archived the agent since the limit. The follow-up would interrupt your new turn.
   - At a limit, an agent's pending user-selected destination takes precedence over the account with the most room.
   - Each agent can switch at most 4 times in 10 minutes. The timeline notes when it hits the cap. Pick an account with the account button to continue.
   - Exhausted accounts are skipped until reset. If room returns sooner (e.g. after upgrading or buying credits), click **Mark as available again** (card check mark). See [ChatGPT credits](#chatgpt-credits).

### Choose accounts for new agents

Choose **Setup → New agents → Account selection**. Explicit and next-agent picks take precedence.

- **Default account** keeps the default when usable.
- **Soonest reset** prefers the earliest future weekly reset, then the earliest 5-hour reset if no weekly reset is known. Ties and unknown resets use pacing.
- **Weighted rotation** divides new agents among eligible accounts of equal priority per provider. With weights 2× and 1×, the first gets two of every three starts while both remain eligible. Rotation restarts on plugin reload. Failover uses pacing.
- **Available quota** uses pacing. Without ranked candidates, ChatGPT prefers an account whose weekly reset is within one day and both windows have at least 20% left, provided every available account has complete readings less than 30 minutes old. Otherwise, and always for Claude, pacing applies.

- Project 5-hour use one hour ahead at the current window's usage rate and add 10% per agent placed in the last 10 minutes to account for reading lag. Compare weekly use with elapsed time in the week. Accounts at or projected to reach 80% of the 5-hour window or at 90% weekly usage (**Week nearly used**) rank behind the rest until the relevant reset. Lower scores win, using the higher of the two figures per account. This uses weekly room before expiry, avoids accounts ahead of their week and staggers exhaustion.
- For new Claude agents, unused weekly room at risk of resetting takes precedence among accounts that cleared those gates. Maximize remaining weekly percentage per hour to reset. Deduct 2% per placement in the last 10 minutes, count at least 5 hours and exclude accounts with under 20% of the week left. Use the account-wide weekly window and any reading with a future weekly reset, including Claude Code's cache (often the only idle-account reading). Skip this step for accounts without a qualifying reading. A window reset since its last reading counts by its remaining room.
- With spreading on, automatic switches use the same selection. With it off, most room wins, with 5-hour usage at or above 80% ranked behind accounts below 80%. The **Account** list shows **Weekly reset was near** or **Week would reset unused** when that determined placement. Without the control, the account button's menu reports the same reason (e.g. **Started here: weekly reset was near**). Existing agents otherwise stay put.

With **Available quota** and **Automatic switching** on, each usage reading can move up to 3 Claude agents idle for at least an hour and at most a day off an account projected to reach 80% of its 5-hour window. Destinations need room in both windows, must stay below 80% of their 5-hour window with the agents added and must have used under 90% of the week. Longer-idle agents stay because their next turn costs more without the conversation cached on the destination. Manually assigned agents and ChatGPT agents stay too. ChatGPT threads cannot change accounts.

### Put accounts in an order

Automatic routing at a limit or when a new agent cannot use the default normally favors the most room. Open **Priority and weight** under **…** or expand an account. Set priority (1–9 or unranked) and weight (1–9×, default 1×). Cards show custom values and sort by priority.

- The lowest eligible number wins regardless of remaining room. With Team 1, Work 2 and Personal 3, Personal waits until Team and Work reach their limits.
- Unnumbered accounts come last. The selected strategy breaks ties.
- Full windows rank last regardless of number. Limits, quota maximums and disabled status still apply.
- Priority also determines which account spends a banked reset when all are exhausted.
- Existing agents stay put. Moving makes the next turn cost more because the destination lacks the conversation cache.

### The Account control in the message box

On Paseo 0.16+, new-agent tabs and the New workspace screen show a provider-specific **Account** control (e.g. **Claude account**, **ChatGPT account**) when the provider has multiple accounts. Both app and host need 0.16 because the host must accept agent metadata. The account button's preference also hides this control.

- The first entry leaves the account unspecified and shows the effective route: default, next-agent pick or **Automatic** (most room when spreading is on or the default cannot accept a new agent).
- Choosing an account starts and pins the agent there, like the account button. It overrides spreading and leaves the next-agent pick for an agent with no explicit choice.
- The list excludes signed-out or disabled accounts and, with automatic switching on, limited accounts. If a choice becomes ineligible before sending, normal routing applies.

After the first message, the control stays in place and shows the agent's account.

- Desktop app and browser outside phone layouts use the account pill with icon, usage (e.g. `5h 71 · 7d 66`), chevron and hover tooltip. It opens the account button's menu above the pill, with names, states, second-line usage and reset times, and the same actions and confirmations. Paseo's single-line lists cannot fit those details.
- Phone and tablet apps, phone layouts and the model sheet in narrow windows use a list with usage beside each account. Choosing an account moves the agent. The last entries restore the default and open Accounts.
- In a narrow composer, Paseo moves the control under the model and shows the usage pill above the message box. Visibility is checked at layout (including tab visibility changes) and every half second, so tabs and resizing update the pill. Native phone and tablet apps cannot detect visibility and always show the pill. Phones lack room for the control. Tablets show both.
- The pill also stays visible for actions requiring confirmation: a limited account with an alternative, or **Continue on OpenCode** for Claude on a host with OpenCode.

Turn off **Show the account pill where the Account control doesn't fit** (Accounts → **Account settings → Setup → Composer**, or plugin preferences) to restore the old behavior. The control shows the account name and suppresses the pill even when hidden.

- Older agents get the control at the next session open (usually the next message).
- The control identifies the agent solely through metadata (`zerosub.agent`), written at session open. If the write fails, only the account button is available.

Set `zerosub.account` in creation metadata to the account ID from `$PASEO_HOME/zerosub/state.json`, for example `paseo.agents.create({ …, metadata: { "zerosub.account": "claude-main" } })`. Paseo Subscriptions reads it once at creation.

### Pick the account for the next new agent

A new workspace has no account button and, before Paseo 0.16, no **Account** control. Use **⌘K → "Next new … agent: use …"** or the account card's **plus-square** button to pick the account for the next new agent of that provider on this daemon. It applies across devices, CLI, other agents and schedules, overrides spreading and is consumed even if the account becomes ineligible (signed out, disabled or limited with automatic switching on). In that case normal routing applies. Subsequent agents follow the default. Removing, disabling or signing out the account cancels the pick, as does choosing it again. Unused picks expire silently after 10 minutes. Existing account assignments, resumed conversations, background agents, and Paseo's branch-name, commit-message and PR-text helpers are excluded.

### Claude vs. ChatGPT when switching mid-conversation

- **Claude:** Reopen the same agent on the new account and continue with full history.
- **ChatGPT (Codex):** Account-specific encryption keeps reasoning and threads on their original accounts. At a limit or a manual switch, continue the task in a **continuation agent** in the same workspace. Create its tab on first use and reuse it for the same workspace, account and permission mode. A → B → A → B uses two tabs. Independent tasks use separate tabs even in one workspace.
  - A returning tab gets instructions and progress since its last use and checks the current files and Git diff. Very long instructions retain the first instruction since last use (the original request for a new tab), the latest ones and a count of omissions.
  - Type or switch from any task tab. Only the last-used tab continues through automatic switches and resets. Another tab hitting a limit records where the task went.
  - While any task tab is working or awaiting permission, refuse manual switches until it stops. Automatic switches leave the task in place and record that outcome.
  - A sub-agent's new tab stays under its parent or the parent's current continuation. It archives with the parent and sends no notifications of its own. Paseo reports completion to a parent only for agents it started or prompted, so it does not report the new tab's completion.
  - Send each hand-off at most once. If a lost connection leaves it unconfirmed, stop and identify the tab to check. Pick up legacy continuations at the first switch. New Codex agents start on the chosen account.

### Keep a Codex chat in the same conversation (optional)

**Keep a Codex chat in the same conversation** is off by default and applies to ChatGPT accounts in the same workspace (`chatgpt|<workspace>|<email>`). A manual switch reloads the same agent and waits for your next message. Automatic usage-limit switches also try this route. The same tab alone writes the thread. Before reload, the other account must link `sessions/` to the same directory. A plain directory is insufficient. On Windows, a failed junction warns and leaves that account with the new tab.

Open a new tab when:

- the option is off
- the accounts belong to different workspaces
- either identity is only `chatgpt-email|…`
- the workspace is out of credits
- the other home lacks the shared `sessions/` link
- the first turn after switching cannot decrypt or resume the thread (`invalid_encrypted_content`, `organization_id mismatch`)

On that first-turn failure, restore the previous account and save the continuation record in one write, then open today's continuation tab.

On 2026-11-15, the author's fork continued a conversation from member A to member B in one workspace on macOS 27.0.1 with Codex 0.167.0. A workspace credit limit triggered the switch, a case this option still opens in a new tab. The run covered neither separate workspaces nor email-only identities.

### Share MCP sign-ins between Claude accounts (optional)

**Share MCP sign-ins between Claude accounts** is off by default. Claude Code stores each account's MCP OAuth sign-ins separately (e.g. Linear, Notion), so switching accounts can require signing in again. Sharing makes each server's sign-in available across accounts. Keep it off if you use different identities on the same server (e.g. work and personal Linear), because the newest sign-in wins.

- Every 30 seconds, sync each server's `mcpOAuth` entry in `.credentials.json` between the CLI login and each added account. Copy to an account with no token, or replace its token when both have expiries and the source expires later. Tokens without an expiry only fill missing tokens. Sign-ins and refreshes propagate within a minute.
- Reread under Claude Code's `.storage-write.lock` and change only `mcpOAuth`. Never copy or change the Claude sign-in or create `.credentials.json` for signed-out accounts.
- Remove imported servers from the account's `mcp-needs-auth-cache.json` so new sessions can use them immediately. Open sessions may need `/mcp` to reconnect.
- Signing out revokes the shared tokens everywhere. Signing in again also revokes the old tokens, so other accounts wait for the replacement to sync. Sign in on any account to restore access.
- Accounts tend to refresh shared tokens near expiry together. Servers that rotate refresh tokens each time can leave an account with a spent token requiring `/mcp`. Servers that treat token reuse as theft may sign out all accounts.
- Turning sharing off stops copying and leaves copied sign-ins in place.
- Sharing uses only `.credentials.json`. macOS Keychain and Windows Credential Manager sign-ins are unsupported.

### Banked resets

Some plans come with banked limit resets: ChatGPT's reset credits, and Claude Code's limit resets. When an account has any, its card shows how many are banked and when they expire, with a **Use reset** button. When an agent is stopped by a limit, its account button offers the reset too, and the agent carries on afterwards.

- A reset can't be undone, so Paseo Subscriptions always asks first and says what it refills. Asking again while one is still being used, or within five minutes of one, doesn't spend another.
- **ChatGPT** uses Codex's own reset-credit API, the same one as `/usage` → reset in the Codex CLI. It never spends a credit while nothing is used up.
- **Claude** uses Claude Code's limit-reset endpoint. Anthropic decides which accounts get resets; so far it reports the tested accounts as not eligible, so the button may not appear for Claude. It shows up by itself once an account has a reset.
- **Use banked resets when every account is out** (off by default) spends one automatically, but only when every account of that provider is at its limit and the provider confirms the limit at that moment.

### Codex Fast mode

On Paseo 0.16+, choose **Fast mode** from a ChatGPT subscription's actions in **Paseo Subscriptions**. Enter a `YYYY-MM-DD` date inclusive through the UTC day, or select **Clear** to end early. Dates are per login, so a banked reset or offer can apply to just that login.

Paseo Subscriptions checks the latest usage and switches only Standard agents whose models offer Fast in Paseo's speed control. Fast pauses at 90% weekly usage, another full account-wide window, a quota ceiling or unavailable current usage. It can resume from a fresh reading with room before expiry.

Paseo applies speed to new agents when possible routes agree. If they differ, the account used at session open determines speed, and the first turn may start at Standard. Open agents adopt the change on their next turn. Expiry or **Clear** restores Standard for agents Paseo Subscriptions switched to Fast.

Fast usually consumes more included allowance per turn. See [OpenAI's Fast mode support](https://learn.chatgpt.com/docs/agent-configuration/speed) and [usage multipliers](https://learn.chatgpt.com/docs/pricing#speed-multipliers).

### ChatGPT credits

Codex can spend prepaid ChatGPT credits at the account limit. These credits differ from banked reset credits. The card displays them under the usage bars (e.g. "57,714 ChatGPT credits left"), and the account button shows them beside usage.

- By default, limited accounts are skipped until reset, even with credits. New agents use other accounts' free room first. Resets expire unused room, while credits persist. **Mark as available again** lasts only until the next reading confirms the limit.
- **Use ChatGPT credits when a limit is reached** (off by default, in Accounts or plugin preferences) keeps accounts with credits in use at the limit. New agents can spend credits even when another account has room.
- A limit that stopped a Codex agent persists until reset even with this setting on, because credits failed to cover it.

### Claude extra usage

For Claude pay-as-you-go extra usage, the card shows the status below the bars, plus monthly spend and cap when Anthropic reports them (e.g. "Extra usage on · $12.34 of $50.00 this month"). This is informational. A full window still triggers normal limit handling and switching.

### When every account of a provider is out

Paseo Subscriptions tries these in order, and a timeline note says which one happened.

1. **Use a banked reset**, if you turned on **Use banked resets when every account is out**.
2. **Move to a paid API account** with room, if you turned on **Use paid API accounts when every subscription is out**: an [OpenAI API-key account](#openai-api-key-accounts) or an [Azure OpenAI account](#azure-openai-accounts) for a ChatGPT agent; an [AWS Bedrock account](#aws-bedrock-accounts) or a Claude account on an API key or token to Anthropic's own API (not one for another endpoint, which is used only when you pick it) for a Claude agent, as it would to another account of its provider. A free reset always goes first: these are billed per use. A Claude agent moves back once a subscription account has room. Pi accounts never stand in.
3. **Fork the chat to the other provider**, if you turned on **When every account is out, fork the chat to the other provider** (off by default). A stopped Claude chat continues in a new ChatGPT agent, or the other way round:
   - The new agent opens in the same workspace (under the same parent, for a sub-agent) with the conversation so far and goes straight back to work. If that conversation began as a hand-off itself, only the start and end of the earlier one are quoted. It uses the other provider's default model and its account with the most room left.
   - **OpenCode instead:** in the settings under the fork switch, **Fork a stopped Claude chat to** can point at **OpenCode** rather than ChatGPT. A stopped Claude chat then continues on this host's OpenCode, using the model and thinking option picked there from OpenCode's catalog (or the host's default when the host marks one). OpenCode is a harness, not an account provider: the fork uses no Paseo Subscriptions account, and nothing is added to your accounts. If the saved model or thinking option is no longer in the host's catalog, the fork is refused with a note rather than falling back to another model.
   - On ChatGPT the fork gets a mode no looser than the original's. Bypass becomes Full Access, and Accept File Edits becomes Default Permissions. Codex has no read-only or ask-first mode, so a Claude agent in Plan Mode or Always Ask isn't forked to ChatGPT. On OpenCode the fork gets Plan (for a Claude agent in Plan or Default mode) or Build, under the host's own permission policy, where Build edits files and runs shell without asking. That can allow more than the original's Claude mode; hosts that want it tighter can restrict `permissions` in their `opencode.jsonc`. Choosing OpenCode as the destination is the opt-in.
   - The original agent stays as it was, and prompting it again while its provider is still out points to the same fork rather than starting another.
   - With the option off, a stopped agent's account button offers **Continue on ChatGPT (new agent)…** (or Claude) instead, with a confirmation.
   - By hand, a stopped Claude chat can also continue on OpenCode at any time: its account button offers **Continue on OpenCode (new agent)…**, with or without the automatic fork turned on, using the OpenCode model and thinking option picked in the settings.
4. **Stop and say so**, with the time the account frees up.

## Claude terminal scripts

Fresh installs put Claude scripts in `$PASEO_HOME/paseo-subscriptions/bin` (normally `~/.paseo/paseo-subscriptions/bin`). On an existing install, select **Accounts → Claude → Provider setup → Migrate scripts** to keep managed scripts in sync with `~/.claude-config`, preserving their command names. Copy the new PATH line to your shell profile. The old line still works and may also be needed for scripts the plugin no longer manages. Migration leaves account homes, credentials and shell profiles untouched. Setting `ZEROSUB_LAUNCHER_DIR` overrides the script location and hides migration.

## OpenAI API-key accounts

A ChatGPT (Codex) account can use an OpenAI API key to run agents on OpenAI's API, billed per use by OpenAI.

**Add one.** Under ChatGPT (Codex), choose **Add → OpenAI API key** and enter a name and key. Codex uses its own API-key login (`account/login/start` with `type: "apiKey"`, as in `codex login --with-api-key`) to write the key to the account's `auth.json`. The first turn reveals a refused key and the card asks for a replacement. The key goes only to OpenAI's API. For another endpoint, add an [Azure OpenAI account](#azure-openai-accounts). Use the card's key button to change it. An empty field keeps the key. The registry keeps only a short hash (`api|openai|<hash>`) and the app shows only the last four characters.

**When it's used.** As for an [Azure OpenAI account](#azure-openai-accounts) (see **Routing** there); the timeline says the agent moved to an OpenAI API key, billed per use. It has no usage windows, banked resets or Fast mode.

## Azure OpenAI accounts

A ChatGPT (Codex) account can use an Azure OpenAI resource and key to run agents on your deployments. Azure bills per token. Paseo Subscriptions manages it like any other account.

Under ChatGPT (Codex), choose **Add → Azure OpenAI (API key)** and enter the following.

- **Name**, as for any account.
- **Endpoint** must use `https://`, e.g. `https://<resource>.openai.azure.com/openai/v1`. The plugin removes trailing slashes and normalizes bare resource URLs or those ending in `/openai` to `/openai/v1`.
- **API key**: Key 1 or Key 2 of the resource.

No sign-in. On add or endpoint/key changes, the daemon checks the key with `GET {endpoint}/models` and an `api-key` header. HTTP 401/403 prevents saving. Unreachable endpoints or other responses allow saving with a warning. Use the card's key button to edit the endpoint, key or price table. Leave the key empty to keep it, except when changing the endpoint. Removal requires continuing existing ChatGPT conversations elsewhere or archiving them and deletes the home, key and token counts.

**Models.** Name Azure deployments after their models (e.g. `gpt-5.1-codex`). Paseo sends the agent's model name unchanged as the deployment name.

**Routing.** Billed per use. By default, select it with the account button, `/account <name>` or the next-agent pick, or make it the default for new agents. Automatic routing skips it for limit failover, new-agent balancing, an unavailable default and **Fork the chat to the other provider**.

In **Accounts → Account settings → Limits → Paid fallback** or plugin preferences, enable **Use paid API accounts when every subscription is out**. This host-wide switch defaults to off. Charges can continue after credits run out.

- Automatic routing uses Azure only when all ChatGPT subscriptions are limited, disabled or signed out. A limited agent spends an available banked reset first if **Use banked resets when every account is out** is on. Otherwise it continues in its Azure tab, as with another ChatGPT account. The timeline cites paid Azure fallback and exhausted subscriptions. A stopped Claude chat forked via **Fork the chat to the other provider** can also land on Azure when no ChatGPT subscription has room, with a corresponding note. OpenCode forks use no Paseo Subscriptions account.
- With banked reset use also enabled, new ChatGPT agents, including Claude forks, prefer a limited subscription whose latest reading shows a usable reset. The first turn spends it. Azure is used only when no reset can be spent.
- New agents return to subscriptions once one has room. Existing Azure conversations stay there.

Azure has no 5-hour or weekly limits. Failed turns can impose a cooldown. HTTP 429 sets one minute or Azure's "retry after" (10 minutes max). `insufficient_quota` sets 30 minutes. Completed-turn warnings, such as an MCP server's "HTTP 401 Unauthorized", never affect the account. A failed turn with 401/403 triggers a key check. Mark it signed out until repaired only if Azure also refuses the key. An unreachable endpoint leaves the account unchanged.

**Key storage.** Only the owner can read `$PASEO_HOME/zerosub/homes/codex-<id>/azure.json`, which stores the key, endpoint and prices. The home stays in managed `homes/`, gets no terminal script and is deleted with the key once no open agent uses it. **A folder that's signed in already** only imports Claude Code folders. Re-add Azure with its key. Never link `azure.json` into or out of a Codex home. The registry marks the Azure account and stores a short key hash for duplicate detection. The app gets only the last four characters. The plugin never logs the key.

**Session setup.** Sessions, `AGENTS.md`, skills and other shared entries link to `~/.codex`. There is no `auth.json`. Generate `config.toml` from `~/.codex/config.toml`, removing its top-level `model_provider`, inserting `model_provider = "zerosub_azure"` first and appending this table.

```toml
[model_providers.zerosub_azure]
name = "Azure OpenAI"
base_url = "https://<resource>.openai.azure.com/openai/v1"
env_key = "ZEROSUB_AZURE_OPENAI_API_KEY"
wire_api = "responses"
```

At session open, regenerate the config if `~/.codex/config.toml` changed. Set `CODEX_HOME` to the account home and `ZEROSUB_AZURE_OPENAI_API_KEY` from `azure.json`. Codex sends `Authorization: Bearer`, which Azure's v1 API accepts.

**Usage.** Instead of bars, the card reports UTC calendar-month input, cached input and output tokens plus estimated cost. After each turn, read `~/.codex/sessions/…/rollout-…-<thread>.jsonl` and add usage since the last count. Store monthly totals by model in `$PASEO_HOME/zerosub/api-usage.json`. Estimate from Codex counts using account rates in USD per million input, cached input and output tokens by model. Unpriced cached input uses the input rate. With no prices, show "cost unknown". Azure's bill is separate.

**Limitations.**

- As in Codex, a `profile` in `~/.codex/config.toml` can override `model_provider`. Leave inline `model_providers = { … }` unchanged. Codex writes (e.g. project trust) go to the generated copy and are lost on regeneration. Set them in `~/.codex/config.toml`.
- The key reaches Codex through the session's environment, which Paseo starts the agent with; anything that can read that process's environment can read it.
- Counts require the Codex session file. A missing file (more than 120 days back or stored elsewhere) counts as "couldn't be counted", and the card flags incomplete totals. Terminal turns are excluded.
- Existing Azure conversations keep their tabs. Only new agents return to subscriptions when room is available.

## AWS Bedrock accounts

A Claude account can run Claude Code on Amazon Bedrock in your AWS account. AWS bills per token. Paseo Subscriptions manages the account like any other.

Under Claude, choose **Add → AWS Bedrock** and enter the following. The same chooser offers a Claude subscription, an API key or token, and a signed-in folder.

- **Name**, as for any account.
- **AWS region** code, e.g. `us-east-1` or `eu-central-1`. On opening the form, look up the daemon's `AWS_REGION` or `AWS_DEFAULT_REGION`, its profile region in `~/.aws/config` (or `AWS_CONFIG_FILE`), or its EC2 instance region (IMDSv2). Lookup takes at most 1.5 seconds and never runs at startup.
- **Credentials**, from one of:
  - **Host's AWS credentials**: the AWS default chain where the daemon runs (its environment, `~/.aws`, an EC2 instance or ECS task role). Nothing is stored.
  - **AWS profile**: a profile in the host's `~/.aws/config`. Only its name is stored.
  - **Access key**: an access key ID and secret, with a session token for temporary credentials. Stored in the account's home (see below).
- **Models** (optional). Supply model or inference-profile IDs enabled in your AWS account for `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL`. Empty fields keep Claude Code's Bedrock defaults. Claude Code maps Paseo IDs (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`). Its `opus`, `sonnet` and `haiku` aliases can default to older, unavailable models (e.g. a Sonnet 4.5 profile for `sonnet` in `eu-central-1`). If an alias fails, set Opus, Sonnet and Haiku to enabled inference profiles such as `global.anthropic.claude-sonnet-5-5`.

No sign-in. On add or credential/region changes, the daemon runs `aws sts get-caller-identity`, then `aws bedrock list-inference-profiles` in the region if `aws` is installed. Missing, invalid or expired credentials and nonexistent profiles prevent saving. A missing CLI, offline host or refused profile listing permits saving with a warning. The first turn confirms access. Edit the region, credentials, models or rates with the card's key button. An empty secret keeps it for the same key ID. Removal moves agents to the default, deletes token counts and deletes the home, settings and access key once no open agent uses it.

**Routing.** As for [Azure OpenAI accounts](#azure-openai-accounts): selected by hand or as the default, skipped by automatic routing unless the same **Use paid API accounts when every subscription is out** switch is on. Then it takes over as a last resort:

- Automatic fallback requires every Claude subscription to be limited, disabled or signed out. A limited agent first tries another subscription with room, then a usable banked reset if **Use banked resets when every account is out** is on. Only then does it switch to Bedrock in place, with a timeline note that paid Bedrock replaced exhausted subscriptions.
- With banked reset use enabled, a limited subscription whose latest reading shows a usable reset takes priority. New agents start there. Existing agents stay on resume or the 30-second check and spend the reset on their next turn. Without a usable reset, agents can start on or switch to Bedrock.
- Bedrock fallback does not pin agents. When their own or another subscription has room, or has a usable banked reset with reset use enabled, the 30-second check moves them back and notes it in the timeline. New agents also return to subscriptions. This includes ChatGPT continuations landed on Bedrock via **Fork the chat to the other provider** or **Continue on Claude (new agent)…**. Explicit picks and Bedrock defaults stay. Changing away from a Bedrock default with **Move open agents when the default changes** off keeps open agents pinned there.

**Claude's Auto mode.** Paseo refuses Auto-mode turns on Bedrock ("Claude Auto mode requires the Anthropic API"). Auto is Paseo's default Claude mode. For Auto and unknown modes, failover, new and resumed agents, the 30-second check and ChatGPT forks skip Bedrock. Eligible direct Anthropic keys remain available with paid fallback enabled. If this leaves an agent limited, its timeline explains why and asks for a different mode, e.g. Accept File Edits. Paseo cannot supply the mode before creation. On 0.16+, the plugin records `zerosub.created-mode` when paid fallback is on and a Bedrock account exists, letting eligible new agents start on Bedrock. On older versions, agents start on a subscription and only move after first-turn failover. Explicit or default Auto-mode placement still receives Paseo's refusal. The timeline asks for another mode and the account stays unchanged.

Bedrock has no 5-hour or weekly limits. Read failed-turn failures and error rows and Claude Code's own "API Error: …" replies among the last two replies, even on completed turns (Paseo before 0.16 marks those turns completed). Ignore replies that merely quote errors, and ignore completed-turn warnings, error rows or tool output, e.g. MCP "HTTP 401 Unauthorized" or a command's `AccessDenied`.

- Throttling (`ThrottlingException`, HTTP 429, "Too many tokens") sets a one-minute cooldown. `ServiceQuotaExceededException` sets five minutes. While every subscription is exhausted, agents stay on Bedrock during failover, idle moves and the 30-second check. The refused agent reports that every account is limited.
- For `AccessDeniedException`, HTTP 401/403, invalid or expired security tokens or missing credentials, recheck with `aws sts get-caller-identity`, then `aws bedrock list-inference-profiles`. Mark signed out until settings change only if AWS also refuses, and show its reply on the card. If the check passes or cannot run (missing CLI or unreachable AWS), keep the account usable and log the result.
- Bedrock-specific model refusals ("You don't have access to the model with the specified model ID", "The provided model identifier is invalid", or a required inference profile) mark the account signed out without rechecking valid credentials. Update its model overrides.
- Claude Code's regional model refusal ("The model … is not available on your bedrock deployment") leaves the account available for other models. The timeline names the model and suggests configuring model overrides (see **Models**) or choosing another agent model.

**Credential storage.** The owner-only file `$PASEO_HOME/zerosub/homes/claude-<id>/bedrock.json` stores the region, credential source, profile name, model overrides, prices and, for access-key authentication, the key ID, secret and session token. The home stays managed in `homes/`, never moves to `~/.claude-config` or the selected Claude folder, and has no terminal script because the access key is passed in the session environment. Removal deletes it and `bedrock.json`. **A folder that's signed in already** rejects folders containing `bedrock.json`. Re-add via **AWS Bedrock**. Never link `bedrock.json` into or out of a Claude home. The registry records `provider: "bedrock"`, region, source and a short hash of the access key ID. Claude API-key accounts lack the marker and keep their form. The app gets only the ID's last four characters. The plugin never logs secrets and redacts them in displayed `aws` output.

**Session setup.** Shared entries link to `~/.claude`, and the home has no sign-in. Set `CLAUDE_CONFIG_DIR` to the home, `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION` and `AWS_DEFAULT_REGION`. Blank `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` and the Vertex and Foundry switches to prevent other endpoints or sign-ins. Apply the credential source below.

- Host: the daemon's own AWS variables are left as they are.
- Profile: `AWS_PROFILE` is set, and `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK` are blanked, since they'd come before it.
- Access key: those three are set from `bedrock.json`, read right then, and `AWS_PROFILE` and `AWS_BEARER_TOKEN_BEDROCK` are blanked.

Set model variables from the overrides or blank them to exclude subscription models. Generate `settings.json` from `~/.claude/settings.json` plus the account's `settings.account.json`. Match the session `env` without secrets, remove `apiKeyHelper`, and remove `awsAuthRefresh` and `awsCredentialExport` unless using host credentials. Preserve any proxy set with the account's globe button.

**Usage.** Instead of bars, the card reports UTC calendar-month input, cache read/write and output tokens plus estimated cost. After each turn, count assistant messages written since turn start once each from the shared Claude Code file `~/.claude/projects/<project>/<session>.jsonl`. Store monthly totals by model alongside Azure's in `$PASEO_HOME/zerosub/api-usage.json`. Estimate from Claude Code counts using USD per million input, cache read/write and output tokens by Claude Code model name. Unpriced cache reads/writes use the input rate. With no prices, show "cost unknown". AWS's bill is separate.

**Limitations.**

- An access key reaches Claude Code through the session's environment, which Paseo starts the agent with; anything that can read that process's environment can read it. Use the host's credentials or a profile to keep it out of Paseo Subscriptions's files.
- Project settings (`.claude/settings.json` in a repository) that set another provider or AWS credentials still apply on top, as they would in Claude Code.
- Token counts need the Claude Code session file. A turn whose file isn't found is counted as "couldn't be counted", and the card says the totals are short. Turns run on the account from a terminal aren't seen.
- The check covers the credentials, not each model: a model your AWS account hasn't enabled in the region shows up as a refusal on its first turn.

## Pi accounts

Install [Pi](https://github.com/earendil-works/pi) on the daemon host to show the Pi section. Its first card uses the CLI login from `~/.pi/agent` or the daemon's `PI_CODING_AGENT_DIR`. The plugin creates that directory and its `sessions` subdirectory if sharing needs them. It edits CLI files only when you change the key or proxy from the card. With a proxy set, it configures agents as below and checks the IP Anthropic sees. Otherwise agents use Paseo's usual settings. Scripts and other external folders require an added account. Select **Add** under Pi.

- **Anthropic API key**, sent as `x-api-key`.
- **Base URL** (optional): a gateway that speaks Anthropic's API. Empty uses `https://api.anthropic.com`, even when Pi's own `models.json` sends Anthropic's requests somewhere else.
- **Proxy** (optional) routes all agent requests, including other providers. Edit it with the card's globe button. The card shows the IP Anthropic sees (e.g. `IP: 203.0.113.7 (US)`) by fetching Anthropic's `cdn-cgi/trace` through the proxy on add, proxy change and every 30 minutes. Check the CLI login only with a proxy and no Anthropic redirect in `models.json`. Skip added accounts with a custom base URL.

Choose a Pi account via the agent's account button or `/account`, or make it the default. Pi moves agents in place by reopening the session file on the other key. Any Pi account, including the CLI login, may bill per use, so Paseo Subscriptions never automatically routes agents onto Pi accounts. "Balance new agents" leaves new Pi agents on the default and agents with refused keys stay until you pick another account. Pi reports no usage, so its accounts have no usage bars, banked resets or automatic switching. They never fork to another provider.

The CLI login card's key button updates the Anthropic key in `auth.json` (`anthropic`, replacing any Anthropic `/login` sign-in) and the base URL in `models.json` (`providers.anthropic.baseUrl`). Its globe button sets `httpProxy` in `settings.json`. Terminal `pi` reads these files too.

- For Paseo agents, set `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` ahead of daemon proxy settings. Set `no_proxy`/`NO_PROXY` to the inherited list minus `*` and anything bypassing the proxy for Anthropic, plus `localhost`, `127.0.0.1` and `::1`.
- If any CLI login credential would traverse the proxy over plain `http://`, pass no proxy variables and let Pi apply `httpProxy`. Refuse proxy changes that would expose Anthropic or other providers' keys or sign-ins from `auth.json`, `models.json` (parsed with comments as Pi does) or the environment, at the provider's or model's base URL.
- Follow symlinks and preserve unrelated file content under Pi's lock. Back up each original to `$PASEO_HOME/zerosub/backups/` (last five per file, owner-readable only). Files containing keys or proxy passwords are owner-readable only. Empty key fields keep the saved key, which can go only to its existing base URL.

How it works:

- Added agents get their own `PI_CODING_AGENT_DIR`, created in `$PASEO_HOME/zerosub/homes/pi-<id>` and moved to `~/.pi-config/pi-<account>` beside the terminal script. Set `ZEROSUB_PI_DIR` on the daemon to change the default. The folder button under Pi accounts moves accounts to another folder one at a time.
- Move a folder only if no Pi process uses it as `PI_CODING_AGENT_DIR` (check `ps -E` on macOS, `/proc` on Linux), no agent routed there in the last 30 seconds and no plugin operation is active on it. Sessions and plugin operations do not wait for moves. If either starts during a move, roll back and retry on a later check. After a saved move, new sessions use the new folder. If the folder is absent at both paths, open on Pi's CLI login to avoid using the account without its proxy. Record moves first so the next check can finish or undo them after restart. If Pi recreates the old folder (e.g. via the old script) and blocks rollback, the next check completes the move to the folder holding the key and leaves the recreated one for manual deletion.
- Link the CLI login's settings, extensions, skills, prompts, sessions and other entries except `auth.json`, `models.json` and the model catalog cache (`models-store.json`).
- Store the managed key, base URL and proxy in owner-only `zerosub.json`. The registry stores only a short key hash.
  - Generate `auth.json` from the managed Anthropic key and the CLI login's API keys for other providers. Keep subscription sign-ins (`/login`, OAuth) and their models on the CLI login because independent refreshes would invalidate the copied tokens. Pi expands `$NAME` and executes keys starting with `!`, so escape literal keys (`$` as `$$`, leading `!` as `$!`).
  - Pi prefers stored keys to environment keys. Also blank `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_OAUTH_TOKEN` to keep daemon credentials from the account endpoint. Blank `ANTHROPIC_CUSTOM_HEADERS` because the SDK sends them on every request and an `x-api-key` header can replace the key. Blank `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID` so Pi cannot obtain a federation token when no key resolves.
  - Generate `models.json` from the CLI login's file using the account's Anthropic base URL. Remove other Anthropic keys and headers and per-model `baseUrl` and `headers` overrides so no model sends the account key to the CLI login's endpoint.
  - Regenerate both files every 30 seconds and before session open. Do not edit them or run `/login` in the managed directory.
- Share the CLI login's project sessions (`~/.pi/agent/sessions/--<project path>--`) via `PI_CODING_AGENT_SESSION_DIR` unless the daemon, provider `env` or Pi settings already specify a sessions folder. This lets `pi --resume` find the sessions and Paseo resume them after account removal.
- For managed accounts, `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` override Pi's `httpProxy`. Set `no_proxy`/`NO_PROXY` to the inherited list minus bypasses for Anthropic or the account base URL, plus `localhost`, `127.0.0.1` and `::1`.
  - Accounts without a proxy inherit the CLI login's proxy if set and their key would not cross it over plain `http://`. Keep the base URL host in the bypass list if already present. Otherwise pass no proxy variables and use the daemon network or Pi's `httpProxy` as usual.
  - A managed proxy overlays `httpProxy` onto a local `settings.json` derived from Pi's. Clearing it restores the symlink. Terminal `pi` launched with that folder uses the proxy unless the environment overrides it.
  - A saved key cannot go to a new destination. Re-enter it to change the base URL. To add a proxy for a remote plain `http://` base URL, remove and re-add the account with both settings and the key. This prevents anyone who sees only the key suffix from redirecting it through a proxy that can read it. An explicitly entered key with a plain `http://` URL and proxy is accepted with the form's warning.
  - Reject a proxy if the CLI login's `models.json` sends another provider's stored or environment API key, available to every account, to a remote plain `http://` endpoint. Also reject clearing a proxy if it exposes the account key over plain `http://` via the inherited CLI proxy. If an inheriting account's folder is moving, retry CLI proxy changes after the move.
- Pi extensions are shared and can redirect Anthropic requests after `models.json` loads (e.g. `pi.registerProvider("anthropic", { baseUrl })`), sending the account's key to that destination. Install only extensions you trust with your keys.
- Anthropic's `authentication_error` marks the account signed out. Use **Fix key** on the card to replace the key.
- Each account gets `~/.pi-config/pi-<account>.sh`. Add `~/.pi-config` to `PATH` using the line under Pi accounts, then run e.g. `pi-work.sh`. The script sets `PI_CODING_AGENT_DIR`, reads Paseo's proxy variables and blank `ANTHROPIC_*` key, custom-header and federation variables from the plugin-maintained `zerosub.env` in the account folder, overrides shell exports and runs `pi`. Scripts follow renames. The plugin never overwrites scripts it did not write, so daemons can share the directory.
- Removing a Pi account outside `homes/` leaves its folder, key and script. The script's second line records that Paseo Subscriptions no longer manages it. Restore it via **Add → A folder set up already** with its path. It keeps the key, base URL and proxy and takes the folder name. Accounts still in `homes/` enter cleanup, which deletes the folder and key once no open agent uses it. Pi accounts cannot be disabled because no other Pi account would take over. Change the default or remove the account instead.

Verified on macOS with Pi 1.4.0 and Paseo 0.15.0.

## Grok accounts

Like Pi, Grok is optional. The section appears when a Paseo provider runs `grok agent stdio` (as the built-in Grok entry does) and the daemon host can run `grok`, or when you add a Grok account. Without the CLI, there is no section or warning. The first card uses Grok's CLI login (`~/.grok` or the daemon's `GROK_HOME`) and Paseo's normal launch behavior.

- **Add** under Grok runs `grok login`. A browser on the host completes sign-in automatically. Elsewhere, select **Use a code instead**, open the page on any device and confirm the code shown.
- **Conversations stay on their starting account.** Use the account button, `/account`, next-agent pick or default for new Grok agents. Existing conversations stay put when the default changes and have no hand-off. Start a new agent to use another account.
- **Usage is unavailable** pending verification of successful plan-usage JSON on a supported CLI route. The plugin runs `grok usage --json` in the account home and leaves successful JSON uninterpreted. The card directs you to `/usage` inside Grok and explains timeouts and known CLI errors.
- **No automatic switching, banked resets or cross-provider forks.** The plugin does not monitor Grok turns for limits or sign-outs.
- An account that still has Grok conversations on it can't be removed until you archive them.

How it works:

- Grok providers extend `acp` and run `grok` (including a path or `grok-<version>`) with `agent … stdio`. Leave providers as configured if disabled, joining a shared leader (`--leader`), or supplying login or endpoint overrides in `env` (`GROK_HOME`, `GROK_AUTH`, `GROK_AUTH_PATH`, API-key, external-provider or OIDC variables, `GROK_DEPLOYMENT_KEY` or `GROK_CLI_CHAT_PROXY_BASE_URL`).
- Added agents use `$PASEO_HOME/zerosub/homes/grok-<id>` as `GROK_HOME` and its `auth.json` as `GROK_AUTH_PATH`. Blank known daemon-level login, API-key, external-provider, OIDC, deployment-key and chat-proxy overrides to prevent fallback to another login, key or endpoint.
- The home isolates `auth.json`, MCP `mcp_credentials.json`, fetched account data (`settings_cache.json`, `models_cache.json`, `experiments_remote_opt_out`, team `managed_config.toml` and `requirements.toml`), and process locks, sockets, leader and logs. Linux sandbox policy requires real paths, so the plugin copies `hooks/`, `hooks-paths`, `config.toml`, `trusted_folders.toml`, `sandbox.toml`, `bundled/` and `bundles/` per account. Sync updates changed sources only where the destination still matches the previous copy. Sessions, memory, skills and plugins link to the CLI home.
- Read identity (email, user and team) from the home's `auth.json` without reading the login itself.

Built against Grok 1.0.77 and Paseo 0.15.4 on Linux. A separate daemon verified two real logins running concurrently, next-agent and default routing, historical-session pinning across a reload, and the removal guard. Successful plan-usage JSON, quota exhaustion and removal after archival remain unverified.

## Cursor accounts

Cursor is optional and currently Linux-only. Its section appears when a Paseo provider runs `cursor-agent acp` (as the built-in entry does) and `cursor-agent` runs on the daemon host, or when you add a Cursor account. The first card uses Cursor's CLI login and Paseo's normal launch behavior.

- **Add** under Cursor runs `cursor-agent login`. Follow the link from any device, including a phone, and sign in without a code.
- **Linux only.** On macOS, Cursor uses the Keychain or `~/.cursor/auth.json`. On Windows, it uses `%APPDATA%`. Isolation would move `HOME` or `APPDATA` for the agent and all its tools, so the plugin reports Cursor unavailable there and Paseo starts agents normally. A Cursor variable that isolates only the login would unblock both.
- **Conversations stay on their starting account**, as with [Grok](#grok-accounts).
- **Usage unavailable.** `cursor-agent` exposes no plan usage command. Paseo Subscriptions never queries Cursor's dashboard with the account login. Check it in Cursor's dashboard.
- **No automatic switching or cross-provider forks.** The plugin does not monitor Cursor turns for limits or sign-outs.
- An account that still has Cursor conversations on it can't be removed until you archive them.

How it works:

- Cursor providers extend `acp` and run `cursor-agent`, by name or path, with `acp`. The `agent` alias is excluded. Leave providers as configured if disabled, passing `--api-key` or `--endpoint`, or setting `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN`, `CURSOR_API_ENDPOINT`, `XDG_CONFIG_HOME` or `CURSOR_CONFIG_DIR` in `env`.
- Cursor stores its login in `cursor/auth.json` under `XDG_CONFIG_HOME` (`~/.config`). Added agents, their tools (git, gh, etc.) and Paseo terminals get `$PASEO_HOME/zerosub/homes/cursor-<id>` as `XDG_CONFIG_HOME`. The home mirrors entries from the original `$XDG_CONFIG_HOME` or `~/.config` via links so tools use their usual settings. Only `cursor/` is private to the account.
- With `XDG_CONFIG_HOME` set, Cursor keeps settings, chats and ACP sessions in the account's `cursor/` rather than `~/.cursor`. It links everything from `~/.cursor` or the daemon's `CURSOR_CONFIG_DIR` except the login, `cli-config.json` (identity, request team and team privacy mode) and `statsig-cache.json` (user-ID-scoped feature flags). Chats, ACP sessions and projects stay shared. New accounts copy `cli-config.json` without identity-related entries, retaining model, permissions and sandbox settings.
- Blank daemon `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN` for added accounts because either would override and replace the stored login. The CLI login still uses them and the plugin warns. Blank `CURSOR_CONFIG_DIR` for added accounts to preserve their own `cli-config.json`.
- Read identity (email, user and team) from `cursor-agent status --format json` in the account home without reading the login file.

Built against cursor-agent 2026.11.13 and Paseo 0.15.4 on Linux. The real CLI verified sign-in through link display, signed-out status and folder layout. A separate daemon verified full sign-in from a phone and two concurrent accounts. Second-account resume and plan limits remain unverified.

## Antigravity accounts

On Linux, use Paseo's built-in Antigravity provider with `agy` 1.5+, or a custom profile (`extends: "acp"`) that runs `agy` by name or path, or `agy-<version>`, with `acp`. Leave profiles as configured if disabled, passing directory or endpoint flags (`--gemini-dir`, `--gemini_dir`, `--app-data-dir`, `--app_data_dir`, `--cli_dir_name`, `--cloud_code_endpoint`, `--use_stubby_auth`) or setting `HOME`, `USERPROFILE` or Antigravity auth variables in `env`. The CLI login uses Paseo's environment. For a separate sign-in, select **Antigravity → Add**, open Google's sign-in page and paste the returned code.

Added accounts run `agy` with a private home and file-backed sign-in. Agent tools inherit that home. Select an account for a new agent or set the default. For an idle conversation, select another account from the Account menu. The plugin copies the conversation with `sqlite3` on the daemon host and reopens the tab on that login. If either step is unsafe, it can continue in a new tab. **Automatic switching** can switch to an eligible account on a quota error. **Keep going after a switch** resumes work. As with Claude, matching personal Google sign-ins pause one entry for new agents. For an existing pair, set the preferred entry as default. Desktop identity uses Linux Secret Service via `secret-tool` (`libsecret-tools` on Debian and Ubuntu). Set limits on quota buckets from `agy /usage`. AI credits from `agy /credits` are for reference.

## Several hosts

Install Paseo Subscriptions on every daemon host whose agents should use it. With multiple installations, Paseo shows one **Paseo Subscriptions** sidebar item with a host picker at the top.

- **Accounts, defaults and preferences are per host.** Sign-ins live on the agent host. Accounts and the sign-in dialog identify the host.
- **An agent's account button belongs to its host.** **Manage accounts…** opens Accounts for that host.
- **Sign in separately on each host.** The plugin never copies sign-ins across hosts. Both providers rotate tokens, so sharing a token signs the hosts out. Separate sign-ins work. Limits are per account, so hosts see combined usage and switch at exhaustion.
- **Remote sign-in.** Phones and desktopless hosts default to code sign-in. For a remote desktop host, choose **Use a code instead** unless you're at that computer.
- **Banked resets refill the account on every host.** Automatic use rechecks the provider limit first, preventing two hosts from spending resets on the same limit.

## How it works

Each managed sign-in starts in its own credential home under `$PASEO_HOME/zerosub/homes/`. Added Claude and Pi accounts can move to the folder set in **Provider setup**. Imported homes can stay where they are.

- Sessions receive the account folder as `CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME` for Codex, `PI_CODING_AGENT_DIR` for Pi, `GROK_HOME` for Grok, `XDG_CONFIG_HOME` for Cursor or `HOME` for Antigravity.
- The CLIs keep each home's login separate: Claude in its own keychain entry (`.credentials.json` on Linux), Codex, Grok and Cursor in their own `auth.json`.
- Shared files symlink to `~/.claude`, `~/.codex` or `~/.grok`, including `skills/`, `plugins/` and `projects/` for Claude, and `config.toml`, `sessions/` and other files for Codex and Grok. Codex also shares its thread database through `CODEX_SQLITE_HOME`.
- Claude's `sessions/` registers running sessions. Each account has a separate folder unless it uses `~/.claude/sessions`, where the CLI and all participating accounts can see each other's sessions. Choose **Use the default sessions folder** at creation (sign-in proxy step, API key form or AWS Bedrock form) or use the card's link button later and confirm. Switching copies existing entries without overwriting, retaining the old folder as `sessions.bak-<time>` beside the link. Switching back gives the account an empty folder. Adding an already signed-in folder preserves its contents.
- Claude generates `settings.json` by layering `settings.account.json` over `~/.claude/settings.json`. The account overlay stores Claude Code changes (e.g. `/model`) and the proxy, set at creation or with the card's globe button.
- Claude keeps a separate `.claude.json` for each account's identity, seeded from yours, with MCP servers kept in sync.

The `addHook("agent.open.before")` hook sets these variables on create, resume, refresh and import. Live moves reopen the session via Paseo's reload in 0.16+ or `paseo agent reload` in earlier versions. The CLI cannot find agents other plugins start in background workspaces, so earlier versions move them at the next session start.

- Moves never interrupt a running turn, even one that ends at a limit. On Paseo 0.16+, reload cancels background shells and monitors left running. The 30-second check and moves off a limited account for idle agents wait for background work. Limit failover and requested moves proceed because background work can run for hours (e.g. a dev server). The plugin rechecks the agent just before reload. Automatic moves also require a minute without user activity to protect new messages. Only one move runs per agent at a time.
- A failover reload that fails to land (e.g. Paseo could not close the old session in time or did not answer within a minute) retries up to three times, 15, 30 and 60 seconds apart, while Paseo continues closing the old session. The timeline reports the final result. The follow-up waits for the new account. Turns ending during reload count against the old account until Paseo closes its session.
- Every 30 seconds, the plugin checks open agents and moves those on unusable accounts (limited, signed out, disabled or removed) to their routed accounts. This catches limits detected in usage and moves waiting for turns that never ran. Agents on usable accounts move only on request or at the next session start, even when routing has changed (automatic switching off, cleared limit or restart lost a move). The button shows the pending move. A failed move is not retried for 30 minutes. The timeline notes it once and the move takes effect at the next session start.

Custom providers launched through `sandbox-run` (Workspace Sandbox's `<provider>-sandbox` profiles) use the sandbox sign-in and have no account button. The sandbox cannot access the host account home.

Paseo Subscriptions checks sign-in every 30 minutes and after failures suggesting sign-out ("Not logged in", 401 or "OAuth session expired and could not be refreshed"). All processes sharing a home share its token, and concurrent renewal can look like sign-out. The plugin marks a previously signed-in account signed out only if a second check 10 seconds later agrees.

Plugins and scripts can pin an agent with `zerosub.agents.account` like the account button, or keep it pinned beyond a provider limit with `allowLimited: true`. See [Plugin contracts](#the-zerosubagentsaccount-rpc).

A plugin that stops a session at its own threshold below 100% (e.g. 95% weekly) can move it to a named account before Paseo Subscriptions detects the limit, instead of leaving it stopped while another account has room. See [Plugin contracts](#the-zerosubagentsmove_before_limit-rpc) for `zerosub.agents.move_before_limit`.

Unrouted sessions run and count on the CLI login. This includes routing failures or timeouts over 15 seconds, sessions opened with the plugin off, and CLIs unavailable on the host (e.g. Cursor on macOS or Windows with a Linux registry).

- The button shows the pending move. It runs at the next session start or when the 30-second check finds the CLI login unusable.
- ChatGPT threads with history return to their pinned account, which holds that history. New threads and hand-offs on first open pin to the CLI login and write history there. A plugin-initiated move whose reload falls back this way counts as unsuccessful.
- Paseo Subscriptions forgets the session account when the agent closes (Paseo 0.11+) and at startup for agents closed while the plugin was off. Agents that closed and reopened while it was off show the earlier account until their next session open.

Paseo waits up to 30 seconds for plugins. Move, reset and refresh buttons answer within about 20 seconds and let unfinished work continue. Timelines record completed switches. Account cards show limits refilled by completed resets.

Sign-in runs the official CLIs:

- Claude: `claude auth login`.
- Codex: `codex app-server`'s account API.
- Grok: `grok login --oauth`, or `grok login --device-auth` for the code.
- Cursor: `cursor-agent login`.

Paseo Subscriptions delegates OAuth to the CLIs and never copies provider sign-ins between accounts. It can optionally copy MCP OAuth sign-ins. See [Share MCP sign-ins between Claude accounts](#share-mcp-sign-ins-between-claude-accounts-optional).

## Privacy and security

- Credentials stay in CLI stores. The registry (`$PASEO_HOME/zerosub/state.json`) records names, emails, plans, agent-to-account assignments and continuation links with timeline positions. Handoff text stays in agent histories.
- Each registry write creates an owner-readable-only snapshot in `$PASEO_HOME/zerosub/backups/`. Retention keeps the last 5 writes and the last write in each of 12 recent hours and 7 recent days (24 files max). If the registry is missing, empty, invalid JSON or contains invalid entries (e.g. after a hand edit), Paseo Subscriptions restores the newest snapshot, saves the damaged file as `state.json.bad-<time>` and logs the recovery.
- Claude usage uses the account's current access token and Anthropic's usage endpoint, like Paseo's display and `/usage`. If the request with extra-usage spend fails, retry once without spend to preserve the bars. Paseo Subscriptions never logs, stores or directly refreshes tokens. On manual refresh (↻ beside the title) or reset with an expired token, it runs `claude -p /usage` to let Claude Code renew the sign-in. Background renewal runs at most every 30 minutes per account and only after a recorded reset time or at a 5-hour or weekly limit. Codex usage comes from `codex app-server`.
- Grok usage runs only `grok usage --json` in the account's home. Paseo Subscriptions never calls xAI endpoints or reads Grok tokens, and leaves successful JSON uninterpreted pending CLI contract verification.
- Paseo Subscriptions reads no Cursor usage or tokens and never calls Cursor's dashboard API.
- Banked resets call the provider's reset endpoint with the account's sign-in after explicit confirmation or automatic-use opt-in.
- Removing an account moves its agents to the default. Once no agent is mid-turn on it, the plugin signs it out (`claude auth logout` / `codex` logout / `grok logout` / `cursor-agent logout`) and deletes its home. Abandoned sign-ins follow the same cleanup. After a restart interrupts sign-in, deletion requires the account to be signed out.
- Only homes recorded for cleanup during removal or sign-in can be signed out or deleted. A missing registry entry can indicate damage or a hand edit. Unused folders in `homes/` are left alone and logged at startup.
- External folders (including relocated Claude accounts and imported signed-in folders) remain yours. Removal preserves their sign-in, Keychain entry, files and terminal script. The dialog offers **Also sign it out**, off by default and unavailable for Pi and Claude API-key accounts whose keys live in the folder. If enabled, sign-out waits until no agent runs there and includes the Keychain entry. The folder and script stay. A subsequent signed-in reading counts as failure. After three failures, cleanup stops and leaves the folder as is. The CLI login folder and links to it are exempt from this sign-out.
- Azure OpenAI keys live only in `azure.json` in the account home and go only to the configured endpoint. See [Azure OpenAI accounts](#azure-openai-accounts).
- Bedrock access keys, when present, live only in `bedrock.json` in the account home and go only to its sessions and the checking `aws` command. The form looks up the region on open, never at startup. See [AWS Bedrock accounts](#aws-bedrock-accounts).
- Before removing an account, archive or continue its ChatGPT conversations elsewhere. They cannot move in place. Grok and Cursor conversations must be archived.
- The CLI login cannot be removed. To use the same Claude, ChatGPT, Cursor or Grok subscription in a separate folder, sign in again via **Add** under that provider. Claude also supports importing an already signed-in folder. The plugin pauses the matching CLI entry and routes new agents to the added account if the CLI entry was the default. Existing ChatGPT, Cursor and Grok conversations retain their original sign-in. Enabling either entry pauses the other. Removing the added account restores the CLI entry and its routing if the plugin paused it for that account and it still uses the same subscription.

## Limitations

- **MCP servers that use OAuth** (Linear, Notion, …) store their tokens per Claude account, so sign in to them once on each account, unless you turn on [Share MCP sign-ins between Claude accounts](#share-mcp-sign-ins-between-claude-accounts-optional) (not on macOS).
- **Large Keychain entries delay Claude home moves on macOS.** Added accounts move from `homes/` to `~/.claude-config` or the folder selected under Claude accounts. The plugin copies their Keychain entry as hex via `security -i` stdin, keeping it out of the process list. Its ~4,000-character line limit caps entries at about 1.9 KB. MCP sign-ins (`mcpOAuth`) can exceed that. The account keeps working in its current folder, and its card explains the delay. The plugin rechecks every 30 minutes and moves it once the entry fits.
- **Shared settings affect every account.** In `~/.claude/settings.json`, `apiKeyHelper` or API-key `env` makes all Claude accounts use that key instead of subscriptions. In `~/.grok/config.toml`, an `[auth]` command, customer SSO (`[grok_com_config.oidc]`) or a model's `api_key` similarly signs in every Grok account.
- **Daemon-level Grok sign-in applies only to the CLI login.** The plugin warns when set and clears `GROK_AUTH_PROVIDER_COMMAND` or `GROK_OIDC_ISSUER` and `GROK_OIDC_CLIENT_ID` for added accounts. Accounts that depend on these settings may fail to sign in or stay signed in.
- **Grok conversations stay on their account.** Encrypted reasoning may be account-bound (`encrypted_content_mismatch`). Switching may become possible after a second-account resume is verified. Live switches would also likely hit Paseo's current 3-second reload timeout. See [getpaseo/paseo#8267](https://github.com/getpaseo/paseo/issues/8267).
- **Grok usage is unavailable** and Grok limits do not move agents. See [Grok accounts](#grok-accounts).
- **Cursor conversations stay on their starting account** pending verification of second-account resume.
- **Cursor accounts are Linux only, and Cursor usage is unavailable.** See [Cursor accounts](#cursor-accounts).
- **Cursor tools inherit the account's `XDG_CONFIG_HOME`.** Links to `~/.config` let tools read and update usual settings. New top-level folders land in the account home. Replacing a top-level file replaces the link with a private copy. New files at the top of Cursor's own folder stay in the account's `cursor/`, while shared folders such as `chats/` remain shared. Account removal or unfinished sign-in cleanup deletes the home and files tools created there. Later `cli-config.json` changes (model, permissions) require updating each previously added account.
- **Idle Claude accounts show the latest reading** until used or refreshed. After the reset time or at a limit, background sign-in renewal can refresh it at most every 30 minutes, including after early resets or resets from another host. Anthropic rate-limits the endpoint shared with Claude Code and Paseo, so readings can lag by minutes. The card then gives the reading time. `$PASEO_HOME/zerosub/usage.json` preserves readings across restarts.
- **A Claude process can remain after a move.** Rarely, an untracked second Claude Code process keeps running on the old account for the same session. The plugin leaves processes it did not start alone. This is a Paseo bug. Check with `pgrep -af stream-json` and stop the extra process manually. See [getpaseo/paseo#9408](https://github.com/getpaseo/paseo/issues/9408) and [#4450](https://github.com/getpaseo/paseo/issues/4450).
- **Password-protected daemons.** `paseo agent reload` cannot authenticate. Agents switch at their next session start, as shown in the account button and timeline.
- **Imported Codex threads** (`paseo agent import`) use the CLI login that holds standalone Codex sessions.
- **Background workspace agents** (`paseo workspace create --background`) are absent from Paseo's plugin agent list and have no account button. Use `/account` in the message box. Routing at open, turn-limit failover and account-removal moves still apply. Default changes, disabling accounts and the 30-second check do not move them.
- **ChatGPT device-code sign-in** requires ChatGPT → Settings → Security. Browser sign-in works on the daemon host.
- Tested on macOS with Claude Code 2.1.280, Codex 0.156.1 and Paseo 0.9.1; Grok accounts are built against Grok 1.0.77 and Paseo 0.15.4 on Linux, Cursor accounts against cursor-agent 2026.11.13 and Paseo 0.15.4 on Linux. Linux should work. Windows is untested.

## Plugin contracts

### The `zerosub.state` RPC (read-only)

Read account and routing state via `zerosub.state` on the `zerosub` plugin. `StateViewSchema` defines `version: 1`. Treat an omitted `version` (1.30.0 and earlier) as `1`. Set `refreshUsage` for fresh usage and pass `accountId` to refresh only that account. [StateViewSchema](shared/model.ts)

Stable `accounts[]` fields

| Field | Meaning |
| --- | --- |
| `id` | Stable account ID, such as `claude-main`. |
| `family` | Provider family, such as `claude` or `codex`. |
| `status` | The server reports `ready`, `signed_out`, `limited` or `disabled`. A signed-out account reports `signed_out` even when disabled. A provider limit or a quota ceiling can make an account `limited`. |
| `limitedUntil` | ISO 8601 timestamp when the limit lifts, or `null` when there is no known limit end. |
| `usage` | Latest reading, or `null` when unavailable. Each `usage.windows[]` entry has an `id` (a stable key such as `five_hour`), a display `label`, `usedPercent` (100 means full), and `resetsAt` (an ISO 8601 timestamp or `null` when unknown). |

Stable `agents[]` fields

| Field | Meaning |
| --- | --- |
| `agentId` | Paseo agent ID. |
| `accountId` | ID of the account the agent is routed to. During a pending move this is already the destination. |
| `pinned` | True for an account choice recorded for this agent, including a user pick or an automatic switch. |
| `pendingAccountId` | ID of the account the live session still runs on while an in-place move is pending. It is `null` otherwise, including during Codex hand-offs to another agent. |
| `movable` | True if the provider supports moving a conversation in place or the agent has no history yet. |

On Paseo 0.16+, pass `metadata: {"zerosub.account": id}` at agent creation. The plugin uses this starting account if it can take the agent.

Consumers accept unknown `family` values and omitted optional fields. Only renaming, removing or changing a stable field's meaning increases the version.

### The `zerosub.agents.account` RPC

Use `zerosub.agents.account` on the `zerosub` plugin to pin an agent like the account button. Pass `accountId: null` to restore default routing.

```json
{ "agentId": "agent-1", "accountId": "claude-work", "allowLimited": true }
```

`allowLimited: true` pins an agent past provider limits for accounts that can keep working on extra usage. Routing, mid-turn failover or continuation, and idle-agent moves leave it pinned. A limit stop adds a `zerosub-switch` row with `reason: "limit"`, `outcome: "stayed"`, `continued: false`, `continuedIn: null` and `allowLimited: true`. Without the flag, normal eligibility and failover rules apply.

The flag doesn't lift everything:

- A signed-out or disabled account is still swapped.
- A quota maximum set in Accounts is the user's own ceiling and still applies. A pin to an account at its maximum is refused with or without the flag, and an agent pinned with the flag moves off once its account reaches the maximum.
- Pinning the agent again without the flag, or with `accountId: null`, ends it.

The call throws, and changes nothing, when:

- `allowLimited` is `true` with `accountId: null`.
- The agent is gone, or its provider uses no Paseo Subscriptions accounts.
- The account is missing, of another family, signed out or disabled.
- The account is at its quota maximum, or (without the flag, with automatic switching on) at its limit.
- `allowLimited` is set for Codex, Grok, Cursor or Antigravity. Only Claude and Pi support this flag.

`ReopenSummary` lists the agent in `reopened` once its session moves. `deferred` means it moves after its busy turn. `pending` means it was still moving when Paseo Subscriptions answered (after about 20 seconds); its timeline says how that went. `failed` carries an `error` for a reload that didn't land, and the agent moves when its session next opens. `continuedIn` is only set when a conversation that can't move in place carried on in a new agent; it's always `null` for a pin with `allowLimited`. An empty summary means the agent had no live session to move. The pin is saved in every case except a throw.

Before sending work, verify the agent's `agents[]` entry in `zerosub.state`: `accountId` names the target, `pendingAccountId: null` confirms the session moved, and `allowLimited: true` confirms the flag. Older releases silently drop the input and omit `allowLimited` in state. Creation `metadata["zerosub.account"]` requests only a normally eligible starting account. Follow it with the pin RPC to stay past a limit.

This RPC creates a user pin (`pinned: true` in `zerosub.state`). Call it with `accountId: null` to restore the default and automatic routing.

### The `zerosub.agents.move_before_limit` RPC

Use `zerosub.agents.move_before_limit` on the `zerosub` plugin to move one agent between turns to a named account before its current one reaches a limit. Other plugins can use this at their own thresholds below 100%. The move creates an automatic binding and uses the usual failover guards.

```json
{ "agentId": "agent-1", "accountId": "claude-seat", "stopBackgroundWork": false }
```

```json
{ "outcome": "moved", "reason": null, "retryable": false, "accountId": "claude-seat", "detail": null, "waitingFor": null, "backgroundWork": [], "stopped": [] }
```

```json
{ "outcome": "waiting", "reason": "background_work", "retryable": true, "accountId": "claude-main", "detail": "…", "waitingFor": "background", "backgroundWork": [{ "kind": "shell", "description": "Run the test suite", "command": "bun run test" }], "stopped": [] }
```

| `outcome` | Meaning |
| --- | --- |
| `moved` | The agent's live session runs on the account now. |
| `already` | It ran there already. Nothing changed. |
| `waiting` | A turn (`waitingFor: "turn"`) or background work (`"background"`, listed in `backgroundWork`) is running. Nothing changed and nothing is queued. Ask again once it ends, or with `stopBackgroundWork: true` for background work. |
| `pending` | The reload outlasted the answer (about 20 seconds) and goes on. Read the result from `zerosub.state` or the timeline row. |
| `refused` | Not moved. `reason` says why. |

`reason` is set for `waiting` and `refused`, and is `null` otherwise. `retryable: true` means asking again as is can work later. Treat an unknown `reason` as a refusal that isn't worth retrying. Keep `detail` for display.

| `reason` | Retryable | Meaning |
| --- | --- | --- |
| `busy_turn` | yes | A turn is running. |
| `background_work` | yes | Background work is running. |
| `switch_guard` | yes | It changed accounts 4 times in 10 minutes. |
| `in_progress` | yes | Another move of this agent is under way. |
| `reload_failed` | yes | The reload failed. The agent stays where it was, and its binding is put back. |
| `auto_switch_off` | no | Automatic switching is off in Paseo Subscriptions. |
| `not_open` | no | The agent is closed, archived or gone. |
| `unsupported_provider` | no | This RPC supports only Claude and Pi. It excludes Codex, Grok, Cursor and Antigravity even when `zerosub.state` reports a new agent as `movable`. For Antigravity, use the Account menu. |
| `ineligible_target` | no | The account is missing, of another provider, an API key or paid stand-in (with or without paid API fallback), signed out, disabled, at its limit or at a quota maximum. Also returned when the account reached its limit while the agent reloaded, so routing kept the agent where it was. |
| `user_pinned` | no | The agent is pinned by the user, by `zerosub.agents.account`, or by `metadata["zerosub.account"]` at creation (that request pins a portable agent too). Release it with `zerosub.agents.account` and `accountId: null` first. |
| `landed_elsewhere` | no | The reload worked, but routing opened the agent on another account, which `accountId` names. |

The reply's `accountId` names the live session account at response time (`null` if none). To check later, read `zerosub.state`: `accountId` names the routed account and `pendingAccountId` names the still-live account during a move (`null` once landed).

With `stopBackgroundWork: true`, stop the jobs Paseo can stop within the response deadline, recheck the agent, then reload to end the remaining jobs. If a turn starts or a job cannot be stopped, return `waiting` without reloading. For `moved` and `pending`, `stopped` lists jobs stopped by the call or reload. Other outcomes list only confirmed stops, which persist. Daemon-owned work (including heartbeats) survives reload, never blocks a move and is never stopped.

A landed move writes a `zerosub-switch` row with `reason: "near_limit"`, `outcome: "switched"`, `continued: false` and destination `to`. A reload timeout writes `outcome: "pending"` and defers the move to the next session open. After a `pending` reply, the reload writes the `switched` row if it lands or restores the binding without a row if it fails. `waiting` and `refused` write no row. Only landed moves count against the switch guard. If the call times out, or returns `pending` without a row, check `zerosub.state` as above before retrying.

If a release returns unknown method, keep the agent stopped or on its current account.

### The `zerosub-switch` timeline row

Switch outcomes use a timeline envelope with `type: "plugin"` and `kind: "zerosub-switch"`. `SWITCH_ROW_VERSION` supplies its `version` (currently 1), independent of the RPC version. [SwitchRowSchema](shared/timeline.ts)

The envelope's `data` fields below have been stable since Paseo Subscriptions 1.0.0.

| Field | Meaning |
| --- | --- |
| `family` | Provider family of the source agent. |
| `from` | Display label of the source account, or `null` when unknown. |
| `to` | Display label for the destination. It can be an account ID if the label is unavailable, or the provider name for an OpenCode fork. On a `stayed` row it may name the current account or an attempted destination. |
| `toFamily` | Destination family for a continuation in another managed family, or `null` otherwise. |
| `at` | ISO 8601 timestamp of the timeline event. |
| `reason` | What prompted the switch or attempt, such as `limit`, `manual`, or `exhausted`. `near_limit` (added with `zerosub.agents.move_before_limit`) means another plugin asked to move the agent before its account reached its limit, and comes with `continued: false`. |
| `outcome` | `switched`, `pending`, `continued`, `stayed` or `reset`. |
| `resetsAt` | ISO 8601 timestamp when the relevant limit lifts, or `null` when unknown. |
| `continuedIn` | A continuation reference with `agentId` and `title`, or `null`. Follow the reference whenever present, including on `stayed` rows. |
| `continued` | `true` only means Paseo Subscriptions sent a follow-up. This can happen on an ordinary switch that keeps the same conversation. |

Treat `detail` as display text only. A row with `reason: "exhausted"` and `outcome: "stayed"` means no eligible replacement account was available in the source family. A row with `reason: "limit"`, `outcome: "stayed"` and `allowLimited: true` means the agent is pinned to that account past its limit, so Paseo Subscriptions left it there on purpose; `allowLimited` is absent on every other row.

Consumers accept unknown `reason` and `family` values and missing optional fields. The row version increases only when a stable field is renamed, removed, or changes meaning.

## Development

```bash
git clone https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile
paseo plugin install "$(pwd)"   # run the working copy

bun run typecheck      # client and server bundles, separately
bun run test           # .context guard first, then routing, failover, limit detection, usage, resets, forks
bun run audit:mobile   # no DOM/HTML in client code
paseo plugin reload zerosub
paseo plugin logs zerosub
```

`bun run guard:context` (also runs first inside `bun run test`) fails when any tracked or staged path sits under `.context/`, and `bun run guard:history` fails when any commit since `origin/main` contains one. Keep local scratch out of the repository; the guard works on any machine, no local hook needed.

### Code layout

- `index.client.tsx` registers the React Native UI. Under `client/`, `accounts/` contains the dashboard and sign-in forms, `composer/` the account controls and `settings/` the preferences. Commands, timeline rows, shared controls and the store live at the root.
- `index.server.ts` registers the RPC handlers. In `server/`, `server/service.ts` coordinates `providers/` (CLI and cloud adapters), `routing/` (account selection, failover and continuations), `storage/` (registry, account homes and launchers), `usage/` (readings and budgets) and `runtime/` (processes and proxies).
- `shared/` defines RPC contracts, view models, preferences and formatting.
- Tests sit beside their modules. Cross-feature server suites live in `server/integration/` and share fixtures from `server/testing/`.

Report problems at [github.com/maci0/paseo-subscriptions/issues](https://github.com/maci0/paseo-subscriptions/issues).

## Uninstall

Remove added accounts from **Accounts** before uninstalling. For external Claude homes, select **Also sign it out** when offered if you want to remove the sign-in. Removal preserves external folders and scripts. Before deleting the plugin's data directory, wait for managed-account cleanup to finish. See [Privacy and security](#privacy-and-security).

```bash
paseo plugin remove zerosub
rm -rf ~/.paseo/zerosub
```
