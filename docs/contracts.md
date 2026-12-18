# Plugin contracts

[All guides](../README.md#guides)

- [Upgrade to 2.7](#upgrade-to-27)
- [The `subscriptions.state` RPC (read-only)](#the-subscriptionsstate-rpc-read-only)
- [The `subscriptions.agents.account` RPC](#the-subscriptionsagentsaccount-rpc)
- [The `subscriptions.agents.move_before_limit` RPC](#the-subscriptionsagentsmove_before_limit-rpc)
- [The `zerosub-switch` timeline row](#the-zerosub-switch-timeline-row)

## Upgrade to 2.7

Use `subscriptions.*` for RPCs and agent metadata. Replace the old `zerosub.` prefix in callers. There are no RPC aliases. From 2.8, target plugin ID `paseo-subscriptions`. [Migrate existing installations](migration.md). The timeline row kind stays unchanged. Every `subscriptions.*` input is strict (`z.strictObject` in `shared/rpc.ts`, `shared/planning.ts` and `server/rpc-move.ts`): a request carrying an undeclared field is refused instead of silently stripped.

## The `subscriptions.state` RPC (read-only)

Read account and routing state via `subscriptions.state` on the `paseo-subscriptions` plugin. `StateViewSchema` defines `version: 1`. Treat an omitted `version` (1.30.0 and earlier) as `1`. Set `refreshUsage` for fresh usage and pass `accountId` to refresh only that account. [StateViewSchema](../shared/model.ts)

Stable `accounts[]` fields

| Field | Meaning |
| --- | --- |
| `id` | Stable account ID, such as `claude-main`. |
| `family` | Provider family, such as `claude` or `codex`. |
| `status` | The server reports `ready`, `signed_out`, `limited` or `disabled`. A signed-out account reports `signed_out` even when disabled. A provider limit or a quota ceiling can make an account `limited`. The schema also accepts `checking`, but the server never sends it; treat it like `ready` if a future server does. |
| `limitedUntil` | ISO 8601 timestamp when the limit lifts, or `null` when there is no known limit end. |
| `usage` | Latest reading, or `null` when unavailable. Each `usage.windows[]` entry has an `id` (a stable key such as `five_hour`), a display `label`, `usedPercent` (100 means full), `resetsAt` (an ISO 8601 timestamp or `null` when unknown), and optionally `burnPerHour` (recent percentage points per hour) and `runsOutAt` (ISO 8601 time the window fills at that pace, or `null`; see [usage.md](usage.md#usage-windows)). |

Optional account fields include `priority` (1–9, unranked if absent), `weight` (1–9, default 1) and `quotaCeilings` by window ID.

Stable `agents[]` fields

| Field | Meaning |
| --- | --- |
| `agentId` | Paseo agent ID. |
| `accountId` | Routed account ID, already the destination during a pending move. |
| `pinned` | True for an account choice recorded for this agent, including a user pick or an automatic switch. |
| `pendingAccountId` | Live session's current account ID during a pending in-place move, `null` otherwise, including during Codex hand-offs to another agent. |
| `movable` | True if the provider supports moving a conversation in place or the agent has no history yet. |

Pass `metadata: {"subscriptions.account": id}` at agent creation. The plugin uses this starting account if it can take the agent.

Consumers accept unknown `family` values and omitted optional fields. Only renaming, removing or changing a stable field's meaning increases the version.

## The `subscriptions.agents.account` RPC

Use `subscriptions.agents.account` on the `paseo-subscriptions` plugin to pin an agent like the account button. Pass `accountId: null` to restore default routing.

```json
{ "agentId": "agent-1", "accountId": "claude-work", "allowLimited": true }
```

`allowLimited: true` pins an agent past provider limits for accounts that can keep working on extra usage. Routing, mid-turn failover or continuation, and idle-agent moves leave it pinned. A limit stop adds a `zerosub-switch` row with `reason: "limit"`, `outcome: "stayed"`, `continued: false`, `continuedIn: null` and `allowLimited: true`. Without the flag, normal eligibility and failover rules apply.

The flag doesn't lift everything:

- A signed-out or disabled account is still swapped.
- A quota maximum set in Accounts is the user's own ceiling and still applies. A pin to an account at its maximum is refused with or without the flag, and an agent pinned with the flag moves off once its account reaches the maximum.
- A live model limit or a model exclusion for the agent's model still applies. A pin to an account that limits or excludes the model is refused with or without the flag, and an agent pinned with the flag moves off once its account limits or excludes the model. The flag lifts provider limits only (see `keepsPastLimit` in `server/routing/eligibility.ts`).
- Pinning the agent again without the flag, or with `accountId: null`, ends it.

The call throws, and changes nothing, when:

- `allowLimited` is `true` with `accountId: null`.
- The agent is gone, or its provider uses no Paseo Subscriptions accounts.
- The account is missing, of another family, signed out or disabled.
- The account is at its quota maximum, or at a live model limit or model exclusion for the agent's model, or (without the flag, with automatic switching on) at its limit.
- `allowLimited` is set for Codex, Grok, Cursor or Antigravity. Only Claude and Pi support this flag.

`ReopenSummary` lists the agent in `reopened` once its session moves. `deferred` means it moves after its busy turn. `pending` means it was still moving when Paseo Subscriptions answered (after about 20 seconds); its timeline says how that went. `failed` carries an `error` for a reload that didn't land, and the agent moves when its session next opens. `continuedIn` is only set when a conversation that can't move in place carried on in a new agent; it's always `null` for a pin with `allowLimited`. An empty summary means the agent had no live session to move. The pin is saved in every case except a throw.

Before sending work, verify the agent's `agents[]` entry in `subscriptions.state`: `accountId` names the target, `pendingAccountId: null` confirms the session moved, and `allowLimited: true` confirms the flag. Older releases silently drop the input and omit `allowLimited` in state. Creation `metadata["subscriptions.account"]` requests only a normally eligible starting account. Follow it with the pin RPC to stay past a limit.

This RPC creates a user pin (`pinned: true` in `subscriptions.state`). Call it with `accountId: null` to restore the default and automatic routing.

## The `subscriptions.agents.move_before_limit` RPC

Use `subscriptions.agents.move_before_limit` on the `paseo-subscriptions` plugin to move one agent between turns to a named account before its current one reaches a limit. Other plugins can use this at their own thresholds below 100%. The move creates an automatic binding and uses the usual failover guards.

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
| `waiting` | A turn (`waitingFor: "turn"`) or background work (`"background"`, listed in `backgroundWork`) is running. Nothing changed or queued. Ask again once it ends, or with `stopBackgroundWork: true` for background work. |
| `pending` | Reload continues past the response (about 20 seconds). Read the result from `subscriptions.state` or the timeline row. |
| `refused` | Not moved. `reason` says why. |

`reason` is set for `waiting` and `refused`, and is `null` otherwise. `retryable: true` means asking again as is can work later. Treat an unknown `reason` as a refusal that isn't worth retrying. Keep `detail` for display.

| `reason` | Retryable | Meaning |
| --- | --- | --- |
| `busy_turn` | yes | A turn is running. |
| `background_work` | yes | Background work is running. |
| `switch_guard` | yes | It changed accounts 4 times in 10 minutes. |
| `in_progress` | yes | Another move of this agent is under way. |
| `reload_failed` | yes | Reload failed. The agent stays put and its binding is restored. |
| `auto_switch_off` | no | Automatic switching is off in Paseo Subscriptions. |
| `not_open` | no | The agent is closed, archived or gone. |
| `unsupported_provider` | no | This RPC supports only Claude and Pi. It excludes Codex, Grok, Cursor and Antigravity even when `subscriptions.state` reports a new agent as `movable`. For Antigravity, use the Account menu. |
| `ineligible_target` | no | The account is missing, of another provider, an API key or paid stand-in (with or without paid API fallback), signed out, disabled, at its limit, at a quota maximum, or at a live model limit or model exclusion for the agent's model. Also returned when the account reached its limit while the agent reloaded, so routing kept the agent where it was. |
| `user_pinned` | no | The agent is pinned by the user, by `subscriptions.agents.account`, or by `metadata["subscriptions.account"]` at creation (that request binds a portable agent as `user` too, but only when the named account can take it; otherwise ignored). Release it with `subscriptions.agents.account` and `accountId: null` first. |
| `landed_elsewhere` | no | Reload succeeded, but routing opened the agent on a different account identified by `accountId`. |

The reply's `accountId` names the live session account at response time (`null` if none). To check later, read `subscriptions.state`: `accountId` names the routed account and `pendingAccountId` names the still-live account during a move (`null` once landed).

With `stopBackgroundWork: true`, stop the jobs Paseo can stop within the response deadline, recheck the agent, then reload to end the remaining jobs. If a turn starts or a job cannot be stopped, return `waiting` without reloading. For `moved` and `pending`, `stopped` lists jobs stopped by the call or reload. Other outcomes list only confirmed stops, which persist. Daemon-owned work (including heartbeats) survives reload, never blocks a move and is never stopped.

A landed move writes a `zerosub-switch` row with `reason: "near_limit"`, `outcome: "switched"`, `continued: false` and destination `to`. A reload timeout writes `outcome: "pending"` and defers the move to the next session open. After a `pending` reply, the reload writes the `switched` row if it lands or restores the binding without a row if it fails. `waiting` and `refused` write no row. Only landed moves count against the switch guard. If the call times out, or returns `pending` without a row, check `subscriptions.state` as above before retrying.

If a release returns unknown method, keep the agent stopped or on its current account.

## The `zerosub-switch` timeline row

Switch outcomes use a timeline envelope with `type: "plugin"` and `kind: "zerosub-switch"`. `SWITCH_ROW_VERSION` supplies its `version` (currently 1), independent of the RPC version. [SwitchRowSchema](../shared/timeline.ts)

The envelope's `data` fields below have been stable since Paseo Subscriptions 1.0.0.

| Field | Meaning |
| --- | --- |
| `family` | Provider family of the source agent. |
| `from` | Display label of the source account, or `null` when unknown. |
| `to` | Display label for the destination. It can be an account ID if the label is unavailable, or the provider name for an OpenCode fork. On a `stayed` row it may name the current account or an attempted destination. |
| `toFamily` | Destination family for a continuation in another managed family, or `null` otherwise. |
| `at` | ISO 8601 timestamp of the timeline event. |
| `reason` | What prompted the switch or attempt, such as `limit`, `manual`, or `exhausted`. `near_limit` (added with `subscriptions.agents.move_before_limit`) means another plugin asked to move the agent before its account reached its limit, and comes with `continued: false`. |
| `outcome` | `switched`, `pending`, `continued`, `stayed` or `reset`. |
| `resetsAt` | ISO 8601 timestamp when the relevant limit lifts, or `null` when unknown. |
| `continuedIn` | A continuation reference with `agentId` and `title`, or `null`. Follow the reference whenever present, including on `stayed` rows. |
| `continued` | `true` only means Paseo Subscriptions sent a follow-up. This can happen on an ordinary switch that keeps the same conversation. |

Treat `detail` as display text only. A row with `reason: "exhausted"` and `outcome: "stayed"` means no eligible replacement account was available in the source family. A row with `reason: "limit"`, `outcome: "stayed"` and `allowLimited: true` means the agent is pinned to that account past its limit, so Paseo Subscriptions left it there on purpose; `allowLimited` is absent on every other row.

Consumers accept unknown `reason` and `family` values and missing optional fields. The row version increases
only when a stable field is renamed, removed, or changes meaning.

## Who may call what

The Paseo daemon authenticates clients and invokes these handlers; the plugin adds no caller check of its own ([`SECURITY.md`](../SECURITY.md), [`THREAT_MODEL.md`](THREAT_MODEL.md) T1). The matrix below is the handler-level enforcement that exists today. It assumes a single operator: anyone who can reach the daemon can administer accounts, keys, proxies and imports. Do not expose the daemon to less-trusted clients until the daemon supplies a caller identity the plugin can check.

| Surface | Principal | Objects | Enforcement |
| --- | --- | --- | --- |
| Admin RPCs and the account button (`subscriptions.*`) | Authenticated daemon client (operator) | All accounts, homes, keys, proxies | Daemon authentication only; no per-RPC role check. Handlers validate account and agent IDs against the registry and refuse unknown or wrong-family objects. |
| `subscriptions.accounts.vertex.save` | Authenticated daemon client (operator) | Service account file path, project, region and optional model shortcut | Verifies sign-in and saves routing settings. File contents stay on the host. |
| `subscriptions.state`, `subscriptions.vertex`, `subscriptions.preview` | Authenticated daemon client (operator) | Account list, usage windows, routing simulation | Read-only or display-only; secrets never returned (masked hints only). |
| `subscriptions.plan` | Authenticated daemon client (operator) | One account's renewal or budget plan | Mutating: sets or clears the named account's plan (budgets need a Claude/Codex API account, renewals a subscription); refuses an unknown account. No secrets involved. |
| `subscriptions.agents.account`, `subscriptions.agents.move_before_limit` | Another plugin or the operator | One named agent | Refuses unknown/archived agents and wrong-family, signed-out, disabled or at-limit targets. A user pin is respected: `move_before_limit` refuses a pinned agent before stopping any background work. Removing a pinned-to account ends the pin instead (restoring a paused CLI-login peer where applicable) and moves the agent off it; the pin-release RPC above is the way to unpin without removing. |
| Agent creation `metadata["subscriptions.account"]` | Whoever creates the agent | The new agent only | Binds the new agent as `user` (pinned) only when the named account can take it; otherwise ignored. |
| Usage-source `fetch` | Paseo daemon | One account ID | Returns cached usage windows only; unknown IDs read as unavailable. |
| Lifecycle hooks (`agent.*`, settings) | Paseo daemon | The event's agent | Internal alignment of the daemon-reported agent; no client-supplied object. |

Object checks are deny-by-default at the handler: an unknown account, agent, or login ID throws or reads as unavailable rather than falling through, and a finished sign-in refuses further codes or cancellation rather than replaying its view. There are no roles, tenants, or per-user objects in this single-operator plugin, so there is no horizontal (user-vs-user) access to deny; the deny side that exists is wrong-object, wrong-family, wrong-kind (subscription vs API vs Azure vs Bedrock), signed-out, disabled, at-limit, and pinned refusals, each covered by tests beside its handler (`server/integration/authz-deny.test.ts` for the cross-kind and finished-session cases). Privileged operations are logged to the daemon log (account adds, removals, moves, sign-outs, and key, credential, endpoint and proxy changes, with hints only) without secrets; there is no separate audit store.
