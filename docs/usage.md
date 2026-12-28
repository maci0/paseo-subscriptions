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

**Account display** switches between cards and a table. You can filter by status and sort by priority, remaining quota, next reset or USD cost. Tap a row to manage its account. To set your own order, drag a card by its grip within a provider, or focus the grip and use the arrow keys. The host saves it as **Custom order**. Display choices never affect routing.

**Left** is the smallest distance from a window's use to its maximum, in percentage points. The number of weekly quotas left adds up what remains of the general weekly window of each ready account with a fresh reading. Each plan counts as one quota, whatever its size. Forecasts continue the recent pace (`%/h`) if it is known, or else the average since the window started, and point out 20 percentage points or more that are likely to expire within a day. A reading that is cached, failed or over 30 minutes old is never used for a forecast.

`usage.json` keeps a history for each window: one point for each newer successful reading, 48 at most, and only the first and newest while the figure doesn't change. Points from before the current window are dropped, and a reset clears the history. The recent pace is the change over the points of the last 3 hours, which must span at least 15 minutes. The app receives it as `burnPerHour`, with `runsOutAt`, which is null at zero pace or if the reset comes first. Readings saved by an older version load without a history. The plugin doesn't show the cost of an agent or workspace. The API ledger records only monthly totals per account and token marks per thread.

Cards show the windows the provider reports, their resets, ChatGPT credits and Claude extra usage. A busy account is read about once a minute and after its turns, within the provider's limits, and a busy Claude account about every three minutes. Antigravity can be refreshed by hand every 20 seconds. After a failed reading, automatic ones pause for two minutes and the card keeps the last windows. You can refresh by hand sooner, within the provider's normal spacing. Every refresh follows the provider's retry time, up to 30 minutes. A limit notice applies at once.

Quota bars turn amber at 70% and red at 90% where the theme has enough contrast. A gap in the bar marks how much of the window has passed, when its reset and length are known, so usage beyond it is ahead of the window's pace. It's left out right beside the slider's thumb. The tooltip gives the percentage. Each provider's average takes the highest weekly reading of every signed-in account, disabled ones included. Readings that are cached, failed or over 30 minutes old don't count.

## Set a quota maximum

Drag a quota slider on an account card, or use the arrow keys, to set **Max** for that window. When any window with a maximum reaches it, one for a single model included, the whole account shows **Quota maximum reached**. With automatic switching on, its agents move to another available account if they can. Set **Max** to 100% to remove the maximum. Provider limits still apply, and so do model limits and model exclusions set on the account. When another entry of the same subscription takes over from this one, it gets these maximums and skipped models too, unless it has its own. When someone else signs in to the CLI login, the ones it shares with the added account stay with that account.

## Renewals and reminders

The plan name is read again at sign-in, every 30 minutes and when you select **Refresh usage**. A confirmed change drops the previous plan's quota readings and keeps your sliders, unanswered reset requests and the limits that turns reported. Antigravity shows the consumer tier when the installed CLI provides it through ACP.

Expand a subscription card to set a **Renewal date** and mark it as estimated. Your date replaces the provider's date and note on the card, in **Plan → Next actions** and in reminders. Clear it to use the provider's data again. When two entries share the subscription, set the date on the one in use. The other one gets your date when it takes over or the one in use is removed, unless it has its own. There is no date after a failed billing check, or for a Codex login that is stored only in the system keyring.

- For **Claude**, the date is an estimate: the next monthly anniversary of the active subscription's start, or the last day of a shorter month. Anthropic provides no renewal date.
- For **ChatGPT**, the card shows the renewal, a scheduled plan change or the end of the subscription, and the monthly list price with its currency when it is known. Yearly and discounted plans show no price.
- For **Grok**, the card shows the end of the billing cycle. An older sign-in uses the end of the active grok.com subscription's period and any change or cancellation. Grok provides no price.

**Plan → Next actions** lists billing dates that are coming up, banked resets that expire within seven days, usage windows in their last day with more than 20 percentage points left below their maximum, and budgets at 80% or more. Reminders never change a plan.

**Account settings → Limits → Alerts** sends Paseo notifications.

- **Usage alert** (85% by default, **Off** turns it off) notifies once per window period when a reported window reaches the level, also when it goes straight to the limit. The **Usage alert** on an expanded subscription card replaces the level for that account. Cached and failed readings raise no usage alert.
- **Reset and renewal alerts** notifies once when a banked reset expires within a day, and once on the day before a renewal. Times are the host's, with its time zone.
- Hidden CLI logins raise no alerts. When two entries share a subscription, only the one in use reminds you of its renewal and resets.
- The plugin checks every 5 minutes, starting when a client first loads the accounts or an agent first opens after the plugin started. It keeps sent alerts in `data/alerts.json` for 60 days. A notification that Paseo's rate limit held back is tried again at the next check.

## API budgets

For Claude and Codex API accounts, **Budget and billing cycle** takes a monthly allowance in USD, the local day and time at which the cycle rolls over, an IANA time zone and prices per million tokens. Enter zero for a token type you don't use. Cache writes with a price of zero count at the input price. In a shorter month, a later rollover day falls on the last day. The prices apply to every model and to turns measured on this host from then on. The card estimates how much of the budget is left. Missing readings can make the estimate of your spend too low. **Check provider credits** opens the billing page for direct OpenAI and Anthropic accounts. Alerts are for information and stop nothing. Azure and Bedrock have their own estimates per model and calendar month.

## Vertex AI discovery

**Add → Vertex AI** under Claude, Antigravity or Pi connects a service account. Install `gcloud` on the daemon host. Enter the path of a Google service account JSON file on that host, or leave it empty to use the host's `GOOGLE_APPLICATION_CREDENTIALS`. Never paste the key. The project defaults to the one in the file. **Add account** checks the sign-in and sends no prompt. The project and location decide which models you can use.

Select the account for an agent or make it the default. Vertex AI bills each request. Automatic fallback skips Vertex accounts. Claude uses Vertex publisher models. Antigravity uses Google application credentials with `global`, `us` or `eu`. In Pi, select a `google-vertex/` Gemini model.

**Also use for OpenCode Vertex models** assigns one profile per host. On Linux and macOS, when an agent of Paseo's built-in OpenCode provider opens with a `google-vertex/` or `google-vertex-anthropic/` model, it then gets a local server of its own that uses the profile. Custom OpenCode providers, and servers you set with `PASEO_OPENCODE_SERVER_URL`, use their own settings. After switching between a Vertex model and another provider's model, reopen the session to apply the new launch settings.

If you select a Vertex model for a [Claude hand-off to OpenCode](failover.md#when-every-account-of-a-provider-is-out), the new agent can use the assigned profile and cause Vertex charges even with paid account fallback off. That applies to hand-offs you start and, if you turn on **Fork when all accounts are out** and choose OpenCode as the destination, to automatic ones.

**Composer model shortcut** lets you use a model that is missing from Paseo's menu. Enter a publisher model ID that your project can use, such as `gemini-3.5-flash`. A model in Google's catalog isn't necessarily available to you.

- **Pi** accepts Gemini IDs. Selecting the account in a draft sets the model. If the account is the default, Pi also uses the shortcut when you start without choosing a model.
- **OpenCode** gets a button in a draft's message box for the `google-vertex/` model. Choose `google-vertex-anthropic/` models from OpenCode's own list. A Pi profile that is also used for OpenCode has one shortcut for both.

The registry stores the path of the file and the profile's settings. Provider processes and their tools can read the file, so use a service account made for this purpose with only the permissions it needs. Reopen sessions after changing the settings. Removing a profile leaves the JSON file in place.

**Plan → Discover Vertex AI models** lists the deployed endpoints of one project and region and how traffic is divided between them. It uses the host's active `gcloud` login or a saved Vertex AI account, needs permission to list endpoints and makes no inference requests. An empty list says nothing about access to publisher models.

## Banked resets

Some plans include ChatGPT reset credits or Claude Code limit resets. The card of an account with banked resets shows how many there are, when they expire and **Use reset**. The count includes resets that refill only Fable, shown in parentheses. Use those in Claude under Settings → Usage. An agent stopped at a limit also offers a reset from its account button and continues afterward.

- A reset can't be undone. Using one by hand asks for confirmation and shows what it refills. Asking again while a reset runs, or within five minutes after one, spends no second reset.
- If a reset gets no reply, tries within the next ten minutes repeat the same request. After that, refresh the usage and check how many resets are left before you try again. A cached reading can't settle an unanswered request.
- **ChatGPT** resets use Codex's own reset-credit API, as `/usage` → reset in the Codex CLI does. It never spends a credit while nothing is used up.
- **Claude** resets use Claude Code's limit-reset endpoint. Anthropic decides which accounts are eligible and has reported none of those tested so far. The button appears once a reset is available.
- **Use banked resets** (off by default) spends one automatically, only when every account of the provider is at its limit and the provider confirms the limit at that moment.

## Codex Fast mode

Choose **Fast mode** from a ChatGPT subscription's actions in **Paseo Subscriptions**. Enter a `YYYY-MM-DD` date, today or later. Fast mode lasts to the end of that day in your device's time zone. Select **Clear** to end it early. Each login has its own date, so you can use a banked reset or an offer on just one of them.

The plugin checks the latest usage and switches only agents at Standard speed whose model offers Fast in Paseo's speed control. Fast pauses at 90% of the week, when another account-wide window is full, at a quota maximum or without a current reading. It can start again before the end date once a fresh reading shows room.

A new agent gets the speed at once if every account it might start on has the same one. If they differ, the account the session opens on decides, and the first turn may run at Standard. Open agents change with their next turn. After the end date or **Clear**, agents that the plugin switched to Fast return to Standard.

Fast usually takes more of the included allowance per turn. See [OpenAI's Fast mode support](https://learn.chatgpt.com/docs/agent-configuration/speed) and [usage multipliers](https://learn.chatgpt.com/docs/pricing#speed-multipliers).

## ChatGPT credits

At an account's limit, Codex can spend prepaid ChatGPT credits. They are not the reset credits described above. The card shows them under the usage bars (for example "57,714 ChatGPT credits left"), and the account button shows them beside the usage.

- By default, an account at its limit is skipped until its reset, even with credits. New agents use other accounts' included room first, because a reset ends that room and credits remain. **Mark as available again** lasts only until the next reading confirms the limit.
- **Use ChatGPT credits at the limit** (off by default, in Accounts or plugin preferences) keeps an account with credits in use at its limit. New agents can then spend credits even when another account has room.
- A limit that stopped a Codex agent holds until the reset even with this setting on, because the credits didn't cover it.

## Claude extra usage

For Claude's pay-as-you-go extra usage, the card shows the status below the bars. When Anthropic reports them, it adds the month's spend and cap (for example "Extra usage on · $37.66 left of $50.00 this month"). A full window still counts as a limit and causes a switch.
