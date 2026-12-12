# Switching at a limit

[All guides](../README.md#guides)

- [Automatic switching](#automatic-switching)
- [When every account of a provider is out](#when-every-account-of-a-provider-is-out)
- [Claude vs. ChatGPT when switching mid-conversation](#claude-vs-chatgpt-when-switching-mid-conversation)
- [Keep a Codex chat in the same conversation (optional)](#keep-a-codex-chat-in-the-same-conversation-optional)

## Automatic switching

Open **Accounts → Account settings → Limits**. Keep **Switch at the limit** on to switch at limits. **Paid fallback** is separate and off by default.
- For provider limits, only the CLIs' own notices trigger a switch. [Custom maximums](usage.md#set-a-quota-maximum) apply independently. Recognized notices include Claude Code's "You've hit your 5-hour limit · resets 3pm" ("session limit" before Claude Code 2.1.312) and Codex's "You’ve hit your usage limit…". Claude Code's per-model notices ("You've hit your Fable limit", "You've reached your Fable 5.2 limit") are read too, but they limit that model only: the agent moves to an account that can run its model, idle agents on other models stay where they are, and the account stays available for every other model until the model's window resets.
- The plugin reads completed turns from the agent's timeline and records switch outcomes there.
- **Reload retries** sets how many times to retry a failed reload during an automatic switch (0–3, default 3). Retries wait 15, 30, then 60 seconds.
- **Keep going after a switch** sends the follow-up unless you've written to or archived the agent since the limit. The follow-up would interrupt your new turn.
- At a limit, an agent's pending user-selected destination takes precedence over the account with the most room.
- Each agent can switch at most 4 times in 10 minutes. The timeline notes when it hits the cap. Pick an account with the account button to continue.
- Exhausted accounts are skipped until reset. If room returns sooner (e.g. after upgrading or buying credits), click **Mark as available again** (card check mark). See [ChatGPT credits](usage.md#chatgpt-credits).

## When every account of a provider is out

Paseo Subscriptions tries these in order, and a timeline note says which one happened.

1. **Use a banked reset**, if you turned on **Use banked resets**.
2. **Use paid APIs as a last resort** sends ChatGPT to [OpenAI](api-accounts.md#openai-api-key-accounts) or [Azure](api-accounts.md#azure-openai-accounts) and Claude to [Anthropic](api-accounts.md#anthropic-api-accounts) or [Bedrock](api-accounts.md#aws-bedrock-accounts) if enabled and eligible. Requests are billed per use. Claude returns when a subscription has room. Pi and custom endpoints never stand in.
3. **Fork the chat to the other provider**, if you turned on **Fork when all accounts are out** (off by default). A stopped Claude chat continues in a new ChatGPT agent, or the other way round:
   - The new agent opens in the same workspace (under the same parent, for a sub-agent) with the conversation so far and goes straight back to work. If that conversation began as a hand-off itself, only the start and end of the earlier one are quoted. It uses the other provider's default model and its account with the most room left.
   - **OpenCode instead:** in the settings under the fork switch, **Fork a stopped Claude chat to** can point at **OpenCode** rather than ChatGPT. A stopped Claude chat then continues on this host's OpenCode, using the model and thinking option picked there from OpenCode's catalog (or the host's default when the host marks one). OpenCode is a harness, not an account provider: the fork uses no Paseo Subscriptions account, and nothing is added to your accounts. If the saved model or thinking option is no longer in the host's catalog, the fork is refused with a note rather than falling back to another model.
   - On ChatGPT the fork gets a mode no looser than the original's. Bypass becomes Full Access, and Accept File Edits becomes Default Permissions. Codex has no read-only or ask-first mode, so a Claude agent in Plan Mode or Always Ask isn't forked to ChatGPT. On OpenCode the fork gets Plan (for a Claude agent in Plan or Default mode) or Build, under the host's own permission policy, where Build edits files and runs shell without asking. That can allow more than the original's Claude mode; hosts that want it tighter can restrict `permissions` in their `opencode.jsonc`. Choosing OpenCode as the destination is the opt-in.
   - The original agent stays as it was, and prompting it again while its provider is still out points to the same fork rather than starting another.
   - With the option off, a stopped agent's account button offers **Continue on ChatGPT (new agent)…** (or Claude) instead, with a confirmation.
   - By hand, a stopped Claude chat can also continue on OpenCode at any time: its account button offers **Continue on OpenCode (new agent)…**, with or without the automatic fork turned on, using the OpenCode model and thinking option picked in the settings.
4. **Stop and say so**, with the time the account frees up.

## Claude vs. ChatGPT when switching mid-conversation

- **Claude:** Reopen the same agent on the new account and continue with full history.
- **ChatGPT (Codex):** Account-specific encryption keeps reasoning and threads on their original accounts. At a limit or a manual switch, continue the task in a **continuation agent** in the same workspace. Create its tab on first use and reuse it for the same workspace, account and permission mode. A → B → A → B uses two tabs. Independent tasks use separate tabs even in one workspace.
  - A returning tab gets instructions and progress since its last use and checks the current files and Git diff. Very long instructions retain the first instruction since last use (the original request for a new tab), the latest ones and a count of omissions.
  - Type or switch from any task tab. Only the last-used tab continues through automatic switches and resets. Another tab hitting a limit records where the task went.
  - While any task tab is working or awaiting permission, refuse manual switches until it stops. Automatic switches leave the task in place and record that outcome.
  - A sub-agent's new tab stays under its parent or the parent's current continuation. It archives with the parent and sends no notifications of its own. Paseo reports completion to a parent only for agents it started or prompted, so it does not report the new tab's completion.
  - Send each hand-off at most once. If a lost connection leaves it unconfirmed, stop and identify the tab to check. Pick up legacy continuations at the first switch. New Codex agents start on the chosen account.

## Keep a Codex chat in the same conversation (optional)

**Resume Codex in the same tab** is off by default and applies to ChatGPT accounts in the same workspace (`chatgpt|<workspace>|<email>`). A manual switch reloads the same agent and waits for your next message. Automatic usage-limit switches also try this route. The same tab alone writes the thread. Before reload, the other account must link `sessions/` to the same directory. A plain directory is insufficient. On Windows, a failed junction warns and leaves that account with the new tab.

Open a new tab when:

- the option is off
- the accounts belong to different workspaces
- either identity is only `chatgpt-email|…`
- the workspace is out of credits
- the other home lacks the shared `sessions/` link
- the first turn after switching cannot decrypt or resume the thread (`invalid_encrypted_content`, `organization_id mismatch`)

On that first-turn failure, restore the previous account and save the continuation record in one write, then open today's continuation tab.
