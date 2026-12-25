# Switching at a limit

[All guides](../README.md#guides)

- [Automatic switching](#automatic-switching)
- [When every account of a provider is out](#when-every-account-of-a-provider-is-out)
- [Claude vs. ChatGPT when switching mid-conversation](#claude-vs-chatgpt-when-switching-mid-conversation)
- [Keep a Codex chat in the same conversation (optional)](#keep-a-codex-chat-in-the-same-conversation-optional)

## Automatic switching

Open **Accounts → Account settings → Limits** and keep **Switch at the limit** on. **Paid fallback** is a separate setting and off by default.

- A stopped agent's switch starts with the CLI's own notice, which the plugin reads from the agent's timeline when a turn ends. It recognizes Claude Code's "You've hit your 5-hour limit · resets 3pm" ("session limit" before 2.1.312) and Codex's "You’ve hit your usage limit…", among others. The timeline also records what became of the switch.
- A usage reading at 100% limits the account too. New agents skip it, and its idle Claude agents move at the next 30-second check. Your own [quota maximums](usage.md#set-a-quota-maximum) apply separately.
- A Claude Code notice for one model ("You've hit your Fable limit", "You've reached your Fable 5.2 limit") limits only that model until the reset. The agent moves to an account that can run the model. Agents on other models stay, idle ones included. A spend limit that stops a Fable agent counts the same way while the account's 5-hour and weekly windows are under 90%.
- **Reload retries** sets how many times an automatic switch retries a failed reload (0 to 3, 3 by default). The waits are 15, 30 and 60 seconds.
- **Keep going after a switch** sends the follow-up message, unless you have written to the agent or archived it since the limit. If your message arrives while the follow-up is being sent, the follow-up waits for the end of the turn you started. With the setting off, a ChatGPT agent at a limit stays stopped instead of continuing in another tab, unless **Resume Codex in the same tab** can move it. No other account's banked reset is used for it either.
- If you had already asked for the agent to move to another account, it goes there instead of to the account with the most room.
- An agent switches by itself at most 4 times in 10 minutes. The timeline says when it reaches that number. Pick an account by hand to continue.
- For Grok, a `grok usage` report of a full week limits the account, so new Grok agents go to another Grok account. Existing Grok conversations never switch, because their encrypted reasoning is bound to the account (see [Known limitations](limitations.md#grok)).
- An account that is used up is skipped until its reset. If it has room sooner, for example after an upgrade or after buying credits, click **Mark as available again** (the check mark on the card). See [ChatGPT credits](usage.md#chatgpt-credits).

## When every account of a provider is out

The plugin tries these in order and records the result on the timeline.

1. **Use a banked reset**, if **Use banked resets** is on. The agent's own account comes first, then the others in [priority order](routing.md#priority-and-weight), and the agent moves to the account that was reset. After an automatic reset fails, the plugin leaves that account's resets alone for 30 minutes.
2. **Use paid APIs as a last resort**, if that is on and an account can be used. ChatGPT goes to [OpenAI](api-accounts.md#openai-api-key-accounts) or [Azure](api-accounts.md#azure-openai-accounts), and Claude to [Anthropic](api-accounts.md#anthropic-api-accounts) or [Bedrock](api-accounts.md#aws-bedrock-accounts). Each request is billed. Claude agents return when a subscription has room. Pi accounts and API accounts on a custom endpoint never stand in.
3. **Fork the chat to the other provider**, if **Fork when all accounts are out** is on (off by default). A stopped Claude chat continues in a new ChatGPT agent, or the other way around:
   - The new agent carries the conversation on at once in the same workspace (under the same parent for a sub-agent). It uses the other provider's default model and the account with the most room. If the conversation itself began with a hand-off, only the start and end of the earlier conversation are quoted.
   - To use OpenCode instead, set **Fork a stopped Claude chat to** under the fork switch to **OpenCode**. The chat then continues on this host's OpenCode with the model and thinking option you selected, or with the host's default where the setting says so. A Vertex model can use the [host's assigned Vertex profile](usage.md#vertex-ai-discovery) and cause charges even with paid account fallback off. If either choice is no longer in the host's list, the fork fails with a note and no other model is tried.
   - On ChatGPT the fork gets a mode no looser than the original's. Bypass becomes Full Access, and Accept File Edits becomes Default Permissions. Codex has no mode that only reads or always asks first, so a Claude agent in Plan Mode or Always Ask isn't forked to ChatGPT.
   - On OpenCode the fork gets Plan for a Claude agent in Plan Mode or Always Ask, and Build for any other mode, Auto mode included. The host's own permission policy applies. In Build, it lets OpenCode edit files and run shell commands without asking, which can allow more than the original's Claude mode did. Choosing OpenCode as the destination accepts that. To make it stricter on a host, restrict `permissions` in its `opencode.jsonc`.
   - The original agent stays as it is. A message to it while its provider is still used up points to the same fork.
   - A stopped agent's account button offers **Continue on ChatGPT (new agent)…** (or Claude) and asks for confirmation. If the work already continues in another agent, on either provider, it refuses and names that agent.
   - On a host with OpenCode, a stopped Claude chat's account button also offers **Continue on OpenCode (new agent)…**, with the OpenCode model and thinking option from the settings.
4. **Stop and say so**, with the time at which an account has room again.

## Claude vs. ChatGPT when switching mid-conversation

- **Claude:** the same agent reopens on the new account and continues with its full history.
- **ChatGPT (Codex):** encryption ties reasoning and threads to the account they started on. At a limit, or when you switch by hand, the task continues in a **continuation agent** in the same workspace. Its tab is created on first use and used again for the same workspace and account. If its permission mode differs from the current tab's, the switch is refused. A → B → A → B uses two tabs. Independent tasks use separate tabs, even in one workspace.
  - A tab you return to gets the instructions and progress since it was last used, and checks the current files and Git diff. Very long instructions are cut to the first one since its last use (the original request for a new tab) and the latest ones, with a count of those left out.
  - You can type in or switch from any tab of the task. Only the tab used last follows automatic switches and resets. If another tab hits a limit, its timeline says where the task went.
  - While any tab of the task is working or waiting for a permission, switching by hand is refused until it stops. An automatic switch leaves the task where it is and records that.
  - A sub-agent's new tab stays under its parent, or the parent's current continuation. It is archived with the parent and sends no notifications of its own. Paseo reports to a parent when an agent finishes only if the parent started or prompted that agent, so it doesn't for the new tab.
  - A hand-off is sent at most once. If the connection is lost before it is confirmed, the plugin stops and names the tab to check. Continuations from older versions are recognized at the first switch. New Codex agents start on the chosen account.

## Keep a Codex chat in the same conversation (optional)

**Resume Codex in the same tab** is off by default. It applies to ChatGPT accounts in the same workspace (`chatgpt|<workspace>|<email>`). When you switch by hand, the same agent reloads and waits for your next message. Automatic switches at a usage limit try this too. Only that tab writes the thread. Before the reload, the other account's `sessions/` must be a link to the same directory; a plain directory isn't enough. If creating the junction fails on Windows, the plugin warns and that account keeps using a new tab.

The task continues in a new tab when:

- the option is off
- the accounts belong to different workspaces
- either identity is only `chatgpt-email|…`
- the workspace is out of credits
- the other home has no shared `sessions/` link
- the reload is refused
- the first turn after the switch can't decrypt or resume the thread (`invalid_encrypted_content`, `organization_id mismatch`)

In the last case, the plugin restores the previous account and saves the continuation record in one write, then opens the usual continuation tab. The thread opens new tabs from then on, also after a plugin restart. The plugin keeps this way back until a turn completes on the other account. Until then you can't remove the first account. You can remove the other one once the chat is archived, which returns the thread.

If Paseo doesn't confirm an automatic reload in time, the plugin retries it as **Reload retries** says. If Paseo refuses one of these retries, the task continues in a new tab. If none is confirmed, the timeline says that the move is pending, and the plugin tries again after 30 minutes. If that try is refused, the thread stays on its account and the timeline says so. To continue, send a message or switch by hand. After a switch by hand that Paseo doesn't confirm, the next try also comes after 30 minutes.

A waiting move is canceled when:

- you pick the account the thread runs on
- the work continues elsewhere
- the plugin restarts while the chat is open
- the other account can no longer be used
- for a switch at a limit, the first account has room again

The timeline then says that the thread stays. Paseo takes no timeline notes for a closed chat, so the plugin adds them when its next turn starts, unless the plugin restarts first.
