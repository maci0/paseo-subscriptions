# Quotas and billing

[All guides](../README.md#guides)

- [Usage windows](#usage-windows)
- [Set a quota maximum](#set-a-quota-maximum)
- [Renewals and reminders](#renewals-and-reminders)
- [API budgets](#api-budgets)
- [Vertex AI discovery](#vertex-ai-discovery)
- [Banked resets](#banked-resets)
- [Codex Fast mode](#codex-fast-mode)
- [ChatGPT credits](#chatgpt-credits)
- [Claude extra usage](#claude-extra-usage)

## Usage windows

**Account display** switches between cards and a table. Filter by status or sort by priority, remaining quota, next reset or USD cost. Tap a row to manage the account. Drag a card by its grip within a provider, or focus the grip and use the arrow keys. This saves a **Custom order** on the host. Display choices never affect routing.

**Left** shows the smallest margin to a window maximum in percentage points. Weekly quotas left sum fresh, ready accounts’ general weekly margins, treating each plan as one quota regardless of size. Forecasts extrapolate the recent pace when known (shown as `%/h`), otherwise use since the window began, and flag at least 20 percentage points likely to expire within a day. Cached, failed or over-30-minute-old readings cannot drive forecasts.

The host keeps a short per-window history in `usage.json`: one point per newer successful read, at most 48, trimmed to the current window and cleared on reset. The recent pace is the change over the last three hours of points spanning at least 15 minutes; the view model carries it as `burnPerHour` and the 100% time at that pace as `runsOutAt` (null at zero pace or when the window resets first). Readings saved before this load without history. Per-agent or per-workspace cost is not shown: the API-budget ledger records monthly totals per account and per-thread token marks only.

Cards show reported windows, resets, ChatGPT credits and Claude extra usage. Busy accounts refresh about once a minute and after turns, subject to provider limits. Claude polls about every three minutes while busy. Antigravity allows manual refreshes 20 seconds apart. Failed usage reads pause automatic polls for two minutes and keep the last windows. Manual refresh can retry sooner within normal provider spacing. All refreshes honor provider retry times. Limit notices apply immediately.

Quota bars turn amber at 70% used and red at 90% when theme contrast allows. Each provider averages the highest weekly reading per signed-in subscription, including disabled accounts and excluding cached or failed readings.

## Set a quota maximum

Drag a quota slider on an account card or use the arrow keys to set **Max** for that window. At or above any custom maximum (including a model-specific window), the whole account shows **Limit reached**. With automatic switching on, eligible agents move to another available account. Set **Max** to 100% to remove that cap. Provider limits still apply, as do model limits and model exclusions set on the account.

## Renewals and reminders

Plan names refresh at sign-in, every 30 minutes and when you select **Refresh**. A confirmed change drops the previous plan's quota readings. Your sliders, pending reset claims and limits reported by turns stay in place. Antigravity shows the consumer tier when the installed CLI exposes it through ACP.

Expand a subscription card to set a **Renewal date** and mark it as estimated. Your date replaces the provider's date and note on the card, in **Plan → Next actions** and in reminders. Clear it to use provider data again. A failed billing read or a Codex login held only in the system keyring supplies no date.

- **Claude** estimates the next monthly anniversary of an active subscription's start, using the month's last day if needed. Anthropic supplies no renewal date.
- **ChatGPT** shows the renewal, scheduled plan change or subscription end and the monthly list price with currency when available. Yearly and discounted plans omit the price.
- **Grok** shows the billing cycle end. Older sign-ins use the active grok.com subscription's period end and any change or cancellation. Grok supplies no price.

**Plan → Next actions** lists billing dates, banked resets expiring within seven days, usage windows with room in their final day and budgets at 80% or more. Reminders leave plans unchanged.

**Settings → Limits → Alerts** sends Paseo notifications. **Usage alert** (85% by default, **Off** to stop) notifies once per window period when any reported window reaches it, also when the account goes straight to its limit; an expanded subscription card's **Usage alert** overrides it for that account. Cached or failed readings raise no usage alerts. **Reset and renewal alerts** notifies once when a banked reset expires within a day and once on the day before a renewal date. Times are the host's and name its time zone. Hidden CLI logins raise no alerts. The daemon checks every five minutes after a client has loaded accounts or an agent has opened since the plugin started. Sent alerts are recorded in `data/alerts.json` for 60 days, so restarts do not repeat them; a notification Paseo rate-limits is retried at the next check.

## API budgets

For Claude or Codex API accounts, **Budget and billing cycle** accepts a monthly USD allowance, local rollover day and time, IANA time zone and per-million token rates (zero for unused token types). The rollover day is capped at the end of shorter months. Rates apply across models to future measured turns on this host, starting at setup. Cards estimate the budget left. Missing readings can understate spend. **Check provider credits** opens billing for direct OpenAI and Anthropic accounts. Alerts are informational. Azure and Bedrock retain separate model-specific calendar-month estimates.

## Vertex AI discovery

**Add → Vertex AI** under Claude, Antigravity or Pi connects a service account. Install `gcloud` on the daemon host. Enter the path to a Google service account JSON file there, or leave it blank to use the host’s `GOOGLE_APPLICATION_CREDENTIALS`. Never paste the key. The project defaults to the file’s project. **Verify and add** checks sign-in without sending a prompt. Model access depends on the project and location.

Select the account for an agent or set it as default. Vertex AI is billed per use. Automatic account fallback skips Vertex accounts. Claude uses Vertex publisher models. Antigravity uses Google application credentials with `global`, `us` or `eu`. In Pi, select a `google-vertex/` Gemini model.

**Also use for OpenCode Vertex models** assigns one profile per host. With an eligible profile, Paseo’s built-in OpenCode provider starts a dedicated local server when an agent opens with a `google-vertex/` or `google-vertex-anthropic/` model on Linux or macOS. Custom OpenCode providers and existing servers configured with `PASEO_OPENCODE_SERVER_URL` use their own settings. Reopen the session after switching between a Vertex model and a different model provider to apply the new launch settings.

If you select a Vertex model for a [Claude handoff to OpenCode](failover.md#when-every-account-of-a-provider-is-out), the new agent can use the assigned profile and incur Vertex charges even with paid account fallback off. This applies to manual handoffs and to automatic handoffs if you enable **Fork when all accounts are out** and choose OpenCode as the destination.

**Composer model shortcut** lets you use a model missing from Paseo’s menu. Enter a publisher model ID available to your project, such as `gemini-3.5-flash`. A catalog listing alone does not confirm access.

- **Pi** accepts Gemini IDs. Selecting the account in a draft sets the model. If this account is the default, Pi also uses the shortcut when you start without choosing a model.
- **OpenCode** adds a draft composer button for the `google-vertex/` model. Choose `google-vertex-anthropic/` models from OpenCode’s model picker. A Pi profile with OpenCode enabled shares the shortcut across both.

The registry stores the file path and profile settings. Provider processes and their tools can read that file. Use a dedicated service account with only the required permissions. Reopen sessions after changing settings. Removing a profile leaves the original JSON file in place.

**Planning → Discover Vertex AI models** lists deployed endpoints and configured traffic percentages for one project and region using the host’s active `gcloud` login or a saved Vertex AI account. It requires endpoint-listing permission and makes no inference requests. An empty list says nothing about publisher-model access.

## Banked resets

Banked totals include Fable-only resets, shown in parentheses. Use those in Claude Settings → Usage.

Some plans include ChatGPT reset credits or Claude Code limit resets. Cards with banked resets show the count, expiry and **Use reset**. Agents stopped at a limit also offer resets via the account button and resume afterward.

- Resets are irreversible. Manual resets require confirmation and show what refills. Repeat requests during a reset or within five minutes of one spend no additional reset.
- If a reset gets no reply, retries reuse the same request for ten minutes. After that, refresh usage and check the remaining count before trying again. Cached readings cannot clear an unanswered request.
- **ChatGPT** uses Codex's own reset-credit API, the same one as `/usage` → reset in the Codex CLI. It never spends a credit while nothing is used up.
- **Claude** uses Claude Code's limit-reset endpoint. Anthropic determines eligibility and has reported all tested accounts ineligible so far. The button appears automatically once a reset is available.
- **Use banked resets** (off by default) spends one automatically, but only when every account of that provider is at its limit and the provider confirms the limit at that moment.

## Codex Fast mode

Choose **Fast mode** from a ChatGPT subscription's actions in **Paseo Subscriptions**. Enter a `YYYY-MM-DD` date, which includes that whole day in your device's time zone, or select **Clear** to end early. Dates are per login, so a banked reset or offer can apply to just that login.

Paseo Subscriptions checks the latest usage and switches only Standard agents whose models offer Fast in Paseo's speed control. Fast pauses at 90% weekly usage, another full account-wide window, a quota ceiling or unavailable current usage. It can resume from a fresh reading with room before expiry.

Paseo applies speed to new agents when possible routes agree. If they differ, the account used at session open determines speed, and the first turn may start at Standard. Open agents adopt the change on their next turn. Expiry or **Clear** restores Standard for agents Paseo Subscriptions switched to Fast.

Fast usually consumes more included allowance per turn. See [OpenAI's Fast mode support](https://learn.chatgpt.com/docs/agent-configuration/speed) and [usage multipliers](https://learn.chatgpt.com/docs/pricing#speed-multipliers).

## ChatGPT credits

Codex can spend prepaid ChatGPT credits at the account limit. These credits differ from banked reset credits. The card displays them under the usage bars (for example "57,714 ChatGPT credits left"), and the account button shows them beside usage.

- By default, limited accounts are skipped until reset, even with credits. New agents use other accounts' free room first. Resets expire unused room, while credits persist. **Mark as available again** lasts only until the next reading confirms the limit.
- **Use ChatGPT credits at the limit** (off by default, in Accounts or plugin preferences) keeps accounts with credits in use at the limit. New agents can spend credits even when another account has room.
- A limit that stopped a Codex agent persists until reset even with this setting on, because credits failed to cover it.

## Claude extra usage

For Claude pay-as-you-go extra usage, the card shows the status below the bars, plus monthly spend and cap when Anthropic reports them (for example "Extra usage on · $12.34 of $50.00 this month"). This is informational. A full window still triggers normal limit handling and switching.
