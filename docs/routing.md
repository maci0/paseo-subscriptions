# Account selection

[All guides](../README.md#guides)

## Choose accounts for new agents

For providers with multiple accounts, **Preview** simulates a new agent using current readings. Enter a model or mark one account unavailable to see the pick and reasons. Claude uses Auto mode. Preview starts no agent and consumes no one-time pick or rotation turn.

Choose **Account settings → Setup → New agents → Account selection**. Explicit and [next-agent picks](accounts.md#pick-the-account-for-the-next-new-agent) take precedence. [Priority](#priority-and-weight) ranks eligible accounts before the selected strategy breaks ties.

- **Default account** keeps the default when usable.
- **Soonest reset** prefers the earliest future weekly reset, then the earliest 5-hour reset if no weekly reset is known. Ties and unknown resets use pacing.
- **Weighted rotation** spreads new agents among eligible accounts of equal priority per provider. With weights 2× and 1×, the first gets two of every three starts while both remain eligible. Rotation restarts on plugin reload. Failover uses pacing.
- **Available quota** uses [pacing](#how-pacing-works). ChatGPT prefers an account whose weekly reset is within one day and both windows have at least 20% left, provided every available account has complete readings less than 30 minutes old. Otherwise, and always for Claude, pacing applies.

## How pacing works

- Project 5-hour use one hour ahead at the current window's rate and add 10% per agent placed in the last 10 minutes for reading lag. An account whose reading has a week but no 5-hour window has no 5-hour limit, so agents only count against its week. Compare weekly use with elapsed time in the week. Accounts at or projected to reach 80% of the 5-hour window or at 90% weekly usage (**Week nearly used**) rank behind the rest until the relevant reset. Score each account by its higher figure. Lowest score wins. This uses weekly room before expiry, avoids accounts ahead of their week and staggers exhaustion.
- For new Claude agents, prioritize expiring weekly room among accounts that clear both gates. Maximize remaining weekly percentage per hour to reset. Deduct 2% per placement in the last 10 minutes, count at least 5 hours and exclude accounts with under 20% of the week left. Use the account-wide weekly window and any reading with a future weekly reset, including Claude Code's cache (often the only idle-account reading). Skip this step while any candidate lacks a weekly reading with a future reset. A window reset since its last reading counts by its remaining room.
- With **Available quota**, automatic switches use pacing. With **Default account**, most room wins, with 5-hour usage at or above 80% ranked behind accounts below 80%. The **Account** list shows **Weekly reset was near** or **Week would reset unused** when that determined placement. Without the control, the account button's menu reports the same reason (for example **Started here: weekly reset was near**). Existing agents otherwise stay put.

With **Available quota** and **Switch at the limit** on, each usage reading can move up to 3 Claude agents idle for at least an hour and at most a day off an account projected to reach 80% of its 5-hour window. Destinations need room in both windows, must stay below 80% of their 5-hour window with the agents added and must have used under 90% of the week. Longer-idle agents stay because their next turn costs more without the conversation cached on the destination. Manually assigned agents and ChatGPT agents stay too. ChatGPT threads cannot change accounts.

## Backup model

Under **Account settings → Setup → New agents → Backup provider**, choose Claude, ChatGPT or Antigravity. Select the requested model and its replacement, then **Save**. One pair applies per host. Choose **Disable** to remove the saved backup.

With auto-switching on, a new agent can use the replacement if the requested model has no route and a subscription can run the replacement. The host must list the replacement and support the requested thinking option. Explicit account picks, handoffs, existing sessions and default model requests keep their model. Preview checks the model you enter before substitution.

The catalog cannot guarantee plan access. Models can differ in quality and quota use.

## Model exclusions

Expand a subscription or API account and use **Skip models**. Save up to 32 comma-separated IDs or single words. Matching ignores case. `opus` matches `claude-opus-4`, while `gpt-5.4` matches only that exact ID. Clear the field and save to remove all exclusions.

Automatic selection skips matching accounts when the model is known. Preview another model to compare routes. Unknown and default models match nothing. Exclusions are routing preferences. Manual overrides, pinned threads, disabled auto-switching or a lack of alternatives can keep the original account. Paseo never changes the requested model through this setting.

## Priority and weight

Automatic routing at a limit or when a new agent cannot use the default normally favors the most room. Open **Priority and weight** under **…** or expand an account. Set priority (1–9 or unranked) and weight (1–9×, default 1×). Cards show custom values and sort by priority by default.

- The lowest eligible number wins regardless of remaining room. With Team 1, Work 2 and Personal 3, Personal waits until Team and Work reach their limits.
- Unnumbered accounts come last. The selected strategy breaks ties.
- Full windows rank last regardless of number. Limits, quota maximums and disabled status still apply.
- The default still comes first for new agents, and explicit or next-agent picks still win.
- A near ChatGPT weekly reset only chooses among accounts with the same number as the first eligible one. Idle-agent moves skip numbered accounts that would pass the gate and take the next number.
- Priority also determines which account spends a banked reset when all are exhausted.
- Existing agents stay put. Moves raise next-turn costs because the destination lacks the conversation cache.
