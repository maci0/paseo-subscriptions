# Account selection

[All guides](../README.md#guides)

## Choose accounts for new agents

For a provider with several accounts, **Preview** shows which account a new agent would get from the current readings, and why. Enter a model or mark one account unavailable to compare. Preview starts no agent and uses up no one-time pick or rotation turn.

Choose the strategy in **Account settings → Setup → New agents → Account selection**. An account you choose for an agent, or [pick for the next one](accounts.md#pick-the-account-for-the-next-new-agent), comes first. [Priority](#priority-and-weight) then ranks the accounts that can be used, and the strategy decides between equals.

- **Default account** uses the default while it can be used.
- **Soonest reset** prefers the account whose weekly limit resets first or, if no weekly reset is known, whose 5-hour limit does. Pacing decides ties and unknown resets.
- **Weighted rotation** spreads new agents among a provider's usable accounts of equal priority. With weights 2× and 1×, the first gets two of every three starts while both can be used. The rotation starts over when the plugin reloads. Switches at a limit use pacing.
- **Available quota** uses [pacing](#how-pacing-works). For ChatGPT it prefers an account whose weekly reset is within one day and whose windows all have at least 20% left, if every available account has a complete reading less than 30 minutes old. A plan without a 5-hour window needs only its weekly one. In every other case, and always for Claude, pacing decides.

## How pacing works

- The plugin projects each account's 5-hour use one hour ahead at the current window's rate, and adds 10% for each agent placed in the last 10 minutes, because readings lag. It compares weekly use with the time that has passed in the week. An account that is at 80% of its 5-hour window or projected to reach it, or at 90% of its week (**Week nearly used**), ranks behind the others until the reset. Each account's score is the higher of its two figures, and the lowest score wins. An account with only a weekly window has no 5-hour limit, so agents count only against its week.
- For new Claude agents, weekly room that would expire unused comes first, among accounts below both of those thresholds. The plugin picks the account with the most weekly percentage left per hour to its reset. It takes off 2% for each agent placed in the last 10 minutes, counts at least 5 hours to the reset and leaves out accounts with less than 20% of their week left. It uses the account-wide weekly window and any reading with a weekly reset still to come, Claude Code's cache included, which is often the only reading of an idle account. If one candidate has no such reset, this rule is skipped. In pacing, a window that has reset since its last reading counts as empty.
- With **Available quota**, automatic switches use pacing. With **Default account**, the account with the most room wins, and accounts at 80% or more of their 5-hour window rank behind those below. When one of these rules decided, the **Account** list says **Weekly reset was near** or **Week would reset unused**. Without that control, the account button's menu says so (for example **Started here: weekly reset was near**). Existing agents otherwise stay where they are.

With **Available quota** and **Switch at the limit** on, each usage reading can move up to 3 Claude agents off an account that is projected to reach 80% of its 5-hour window. Only agents idle for between 1 hour and 1 day move. The account they move to needs room in both windows, must stay under 80% of its 5-hour window with the added agents and must be under 90% of its week. Agents idle for longer stay, because their next turn without a cache costs more. So do agents you assigned by hand and ChatGPT agents, whose threads can't change accounts.

## Backup model

Under **Account settings → Setup → New agents → Backup provider**, choose Claude, ChatGPT or Antigravity. Select the requested model and its replacement, then **Save**. A host has one such pair. **Remove** clears it.

With automatic switching on, a new agent can use the replacement if no account can run the requested model and a subscription can run the replacement. The host must list the replacement, and the replacement must support the requested thinking option. Agents with an account you chose, hand-offs, existing sessions and requests for the default model keep their model. Preview checks the model you enter, before any replacement.

The model list can't tell whether your plan includes a model. Models can differ in quality and in how much quota they use.

## Model exclusions

Expand a subscription or API account and use **Skip models**. You can save up to 32 comma-separated IDs or single words. Case doesn't matter. `opus` matches `claude-opus-4`, while `gpt-5.4` matches only that exact ID. **Save skipped models** appears once the list has changed. To remove all exclusions, clear the field and save.

Automatic selection skips an account whose list matches the model, when the model is known. Unknown and default models match nothing. Preview another model to compare. Exclusions are a preference for routing: an account you chose, a thread that can't move, automatic switching turned off or a lack of other accounts can keep an agent on an account that excludes its model. This setting never changes the model you asked for.

## Priority and weight

At a limit, or when the default can't be used, automatic routing takes the account with the most room. To change that, set a priority (1 to 9, or none) and a weight (1× to 9×, 1× by default) under **…** → **Priority and weight** or on the expanded card. Cards show the values you changed and are sorted by priority by default.

- The lowest number among the usable accounts wins, however much room is left. With Team 1, Work 2 and Personal 3, Personal waits until Team and Work reach their limits.
- Accounts without a number come last, and the strategy decides between them.
- An account with a full window ranks last whatever its number. Limits, quota maximums and disabled accounts still count.
- With **Default account**, the default still comes first for new agents. With the other strategies the numbers do. An account you chose, or picked for the next agent, always wins.
- The rule for a near ChatGPT weekly reset compares only accounts with the same number as the first usable one. Moves of idle agents skip a numbered account that they would bring to its threshold and take the next number.
- When all accounts are used up, a stopped agent's own account spends its banked reset first, then the others in priority order.
- Existing agents stay where they are, because a move makes their next turn cost more without the cached conversation.
