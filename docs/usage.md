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

**Account display** switches between cards and a table. Filter by status or sort by priority, remaining quota, next reset or USD cost. Tap a row to manage the account. Display choices never affect routing.

**Left** shows the smallest margin to a window maximum in percentage points. Weekly quotas left sum fresh, ready accounts’ general weekly margins, treating each plan as one quota regardless of size. Forecasts extrapolate use since the window began and flag at least 20 percentage points likely to expire within a day. Cached, failed or over-30-minute-old readings cannot drive forecasts.

Cards show reported windows, resets, ChatGPT credits and Claude extra usage. Busy accounts refresh about once a minute and after turns, subject to provider limits. Claude polls about every three minutes while busy. Antigravity spaces readings at least five minutes apart. Failed usage reads pause automatic polls for two minutes and keep the last windows. Manual refresh can retry sooner within normal provider spacing. All refreshes honor provider retry times. Limit notices apply immediately.

Quota bars turn amber at 70% used and red at 90% when theme contrast allows. Each provider averages the highest weekly reading per signed-in subscription, including disabled accounts and excluding cached or failed readings.

## Set a quota maximum

Drag a quota slider on an account card or use the arrow keys to set **Max** for that window. At or above any custom maximum, even a model-specific one, the whole account shows **Limit reached**. With automatic switching on, eligible agents move to another available account. Set **Max** to 100% to remove that cap. Provider limits still apply.

## Renewals and reminders

Expand a subscription card to set its **Renewal date** and flag an estimate. **Plan → Next actions** lists upcoming renewals, banked resets expiring within seven days, usage windows with room in their final day and budgets at 80% or more. Reminders leave plans unchanged.

## API budgets

For Claude or Codex API accounts, **Budget and billing cycle** accepts a monthly USD allowance, local rollover day and time, IANA time zone and per-million token rates (zero for unused token types). The rollover day is capped at the end of shorter months. Rates apply across models to future measured turns on this host, starting at setup. Cards estimate the budget left. Missing readings can understate spend. **Check provider credits** opens billing for direct OpenAI and Anthropic accounts. Alerts are informational. Azure and Bedrock retain separate model-specific calendar-month estimates.

## Vertex AI discovery

**Discover Vertex AI models** uses the daemon's active Google Cloud CLI login and endpoint-listing permission to list deployed models and traffic shares by project and region. It is read-only, excludes undeployed publisher models and makes no inference requests.

## Banked resets

Banked totals include Fable-only resets, shown in parentheses. Use those in Claude Settings → Usage.

Some plans come with banked limit resets: ChatGPT's reset credits, and Claude Code's limit resets. When an account has any, its card shows how many are banked and when they expire, with a **Use reset** button. When an agent is stopped by a limit, its account button offers the reset too, and the agent carries on afterwards.

- A reset can't be undone, so Paseo Subscriptions always asks first and says what it refills. Asking again while one is still being used, or within five minutes of one, doesn't spend another.
- **ChatGPT** uses Codex's own reset-credit API, the same one as `/usage` → reset in the Codex CLI. It never spends a credit while nothing is used up.
- **Claude** uses Claude Code's limit-reset endpoint. Anthropic decides which accounts get resets; so far it reports the tested accounts as not eligible, so the button may not appear for Claude. It shows up by itself once an account has a reset.
- **Use banked resets** (off by default) spends one automatically, but only when every account of that provider is at its limit and the provider confirms the limit at that moment.

## Codex Fast mode

Choose **Fast mode** from a ChatGPT subscription's actions in **Paseo Subscriptions**. Enter a `YYYY-MM-DD` date inclusive through the UTC day, or select **Clear** to end early. Dates are per login, so a banked reset or offer can apply to just that login.

Paseo Subscriptions checks the latest usage and switches only Standard agents whose models offer Fast in Paseo's speed control. Fast pauses at 90% weekly usage, another full account-wide window, a quota ceiling or unavailable current usage. It can resume from a fresh reading with room before expiry.

Paseo applies speed to new agents when possible routes agree. If they differ, the account used at session open determines speed, and the first turn may start at Standard. Open agents adopt the change on their next turn. Expiry or **Clear** restores Standard for agents Paseo Subscriptions switched to Fast.

Fast usually consumes more included allowance per turn. See [OpenAI's Fast mode support](https://learn.chatgpt.com/docs/agent-configuration/speed) and [usage multipliers](https://learn.chatgpt.com/docs/pricing#speed-multipliers).

## ChatGPT credits

Codex can spend prepaid ChatGPT credits at the account limit. These credits differ from banked reset credits. The card displays them under the usage bars (e.g. "57,714 ChatGPT credits left"), and the account button shows them beside usage.

- By default, limited accounts are skipped until reset, even with credits. New agents use other accounts' free room first. Resets expire unused room, while credits persist. **Mark as available again** lasts only until the next reading confirms the limit.
- **Use ChatGPT credits at the limit** (off by default, in Accounts or plugin preferences) keeps accounts with credits in use at the limit. New agents can spend credits even when another account has room.
- A limit that stopped a Codex agent persists until reset even with this setting on, because credits failed to cover it.

## Claude extra usage

For Claude pay-as-you-go extra usage, the card shows the status below the bars, plus monthly spend and cap when Anthropic reports them (e.g. "Extra usage on · $12.34 of $50.00 this month"). This is informational. A full window still triggers normal limit handling and switching.
