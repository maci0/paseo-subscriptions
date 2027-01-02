# Plugin contracts

[All guides](../README.md#guides)

- [Upgrade to 2.7](#upgrade-to-27)
- [The `subscriptions.state` RPC (read-only)](#the-subscriptionsstate-rpc-read-only)
- [The `subscriptions.agents.account` RPC](#the-subscriptionsagentsaccount-rpc)
- [The `subscriptions.agents.move_before_limit` RPC](#the-subscriptionsagentsmove_before_limit-rpc)
- [Experimental: isolated browser profiles](#experimental-isolated-browser-profiles)
- [The `zerosub-switch` timeline row](#the-zerosub-switch-timeline-row)

## Upgrade to 2.7

RPCs and agent metadata are named `subscriptions.*`. There are no `zerosub.` aliases. From 2.8, the plugin ID is `paseo-subscriptions`. [Migrate existing installs](migration.md). The kind of the timeline row hasn't changed. Every `subscriptions.*` input is a `z.strictObject` (`shared/rpc.ts`, `shared/planning.ts`, `server/rpc-move.ts`), which refuses undeclared top-level fields.

## The `subscriptions.state` RPC (read-only)

Read account and routing state via `subscriptions.state` on the `paseo-subscriptions` plugin. `StateViewSchema` defines `version: 1`. Treat an omitted `version` (1.30.0 and earlier) as `1`. Set `refreshUsage` to read the usage again, and pass `accountId` to do so for one account only. See [StateViewSchema](../shared/model.ts).

Stable `accounts[]` fields:

| Field | Meaning |
| --- | --- |
| `id` | Stable account ID, such as `claude-main`. |
| `family` | Provider family, such as `claude` or `codex`. |
| `status` | The server reports `ready`, `signed_out`, `limited` or `disabled`. A signed-out account reports `signed_out` even when disabled. A provider limit or a quota ceiling can make an account `limited`. The schema also accepts `checking`, which the server never sends. If a future server does, treat it like `ready`. |
| `limitedUntil` | ISO 8601 timestamp when the limit lifts, or `null` when there is no known limit end. |
| `usage` | Latest reading, or `null` when unavailable. Each `usage.windows[]` entry has an `id` (a stable key such as `five_hour`), a display `label`, `usedPercent` (100 means full), `resetsAt` (an ISO 8601 timestamp or `null` when unknown), and optionally `burnPerHour` (recent percentage points per hour) and `runsOutAt` (the ISO 8601 time at which the window is full at that pace, or `null`). See [Usage windows](usage.md#usage-windows). |

Optional account fields include `priority` (1 to 9, no rank if absent), `weight` (1 to 9, 1 by default) and `quotaCeilings` by window ID.

Stable `agents[]` fields:

| Field | Meaning |
| --- | --- |
| `agentId` | Paseo agent ID. |
| `accountId` | ID of the account the agent is routed to. During a pending move, this is already the destination. |
| `pinned` | True for an account choice recorded for this agent, including a user pick or an automatic switch. Can be `false` for Codex, Grok and Antigravity agents, whose conversations keep their account. |
| `pendingAccountId` | During a pending move in place, the ID of the account the open session still runs on. Otherwise `null`, also during a Codex hand-off to another agent. |
| `movable` | True if the provider supports moving a conversation in place or the agent has no history yet. |

Pass `metadata: {"subscriptions.account": id}` when you create an agent. The agent starts on that account if the account can take it.

Expect unknown `family` values and missing optional fields. The version increases only when a stable field is renamed, removed or changes its meaning.

## The `subscriptions.agents.account` RPC

Use `subscriptions.agents.account` on the `paseo-subscriptions` plugin to pin an agent to an account, as the account button does. Pass `accountId: null` to return it to default routing.

```json
{ "agentId": "agent-1", "accountId": "claude-work", "allowLimited": true }
```

`allowLimited: true` keeps an agent on its account past a provider limit, for accounts that can keep working on extra usage. Routing, switches and continuations at a limit, and moves of idle agents leave it there. When a limit stops it, the timeline gets a `zerosub-switch` row with `reason: "limit"`, `outcome: "stayed"`, `continued: false`, `continuedIn: null` and `allowLimited: true`. Without the flag, the usual rules apply.

The flag lifts only provider limits (`keepsPastLimit` in `server/storage/eligibility.ts`). These still apply:

- An agent moves off an account that is signed out or disabled.
- A quota maximum set in Accounts refuses the pin, with or without the flag. A pinned agent moves off when its account reaches one.
- A current limit on the agent's model, or a model exclusion that covers it, does the same.

Pinning the agent again without the flag, or with `accountId: null`, ends it.

The call throws, and changes nothing, when:

- `allowLimited` is `true` with `accountId: null`.
- The agent is gone, or its provider uses no Paseo Subscriptions accounts.
- The account is missing, of another family, signed out or disabled.
- The account is at its quota maximum, or at a live model limit or model exclusion for the agent's model, or (without the flag, with automatic switching on) at its limit.
- `allowLimited` is set for Codex, Grok or Antigravity. Only Claude and Pi support this flag.
- The agent is a Codex, Grok or Antigravity one in a turn, or a Grok one whose conversation is on another account.
- A Codex or Antigravity conversation is already switching accounts.

`ReopenSummary` lists the agent in `reopened` once its session has moved. A Codex thread that moves in the same tab is listed there too while the move waits for its closed chat to open or for Paseo to confirm the reload. `deferred` means that it moves after the turn it is in. `pending` means that it was still moving when Paseo Subscriptions answered, after about 20 seconds, and its timeline will say how that went. `failed` has an `error` for a reload that didn't work, and the agent moves when its session next opens. `continuedIn` is set only when a conversation that can't move in place carried on in a new agent. For a pin with `allowLimited` it is always `null`. An empty summary means that the agent had no open session to move. The pin is saved unless the call throws or the conversation carries on in a new agent.

Before you send work, check the agent's `agents[]` entry in `subscriptions.state`. `accountId` must name the target, `pendingAccountId: null` confirms that the session has moved, and `allowLimited: true` confirms the flag. Older releases ignore the flag without an error and have no `allowLimited` in the state. `metadata["subscriptions.account"]` at creation only asks for a starting account that can be used normally. To stay past a limit, call the pin RPC afterward.

This RPC creates a user pin (`pinned: true` in `subscriptions.state`, but possibly `false` for Codex, Grok and Antigravity agents). Call it with `accountId: null` to restore the default and automatic routing.

## The `subscriptions.agents.move_before_limit` RPC

Use `subscriptions.agents.move_before_limit` on the `paseo-subscriptions` plugin to move one agent between turns to a named account before its current one reaches a limit. Other plugins can call it at a threshold of their own below 100%. The move is recorded as automatic and follows the same safeguards as a switch at a limit.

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
| `moved` | The agent's open session runs on the account now. |
| `already` | It ran there already. Nothing changed. |
| `waiting` | A turn (`waitingFor: "turn"`) or background work (`"background"`, listed in `backgroundWork`) is running. Nothing changed or queued. Ask again once it ends, or with `stopBackgroundWork: true` for background work. |
| `pending` | The reload was still running when the RPC answered, after about 20 seconds. Read the result from `subscriptions.state` or the timeline row. |
| `refused` | Not moved. `reason` says why. |

`reason` is set for `waiting` and `refused`, and is `null` otherwise. `retryable: true` means that the same request can work later. Treat an unknown `reason` as a refusal that isn't worth retrying. `detail` is for display only.

| `reason` | Retryable | Meaning |
| --- | --- | --- |
| `busy_turn` | yes | A turn is running. |
| `background_work` | yes | Background work is running. |
| `switch_guard` | yes | It changed accounts 4 times in 10 minutes. |
| `in_progress` | yes | Another move of this agent is under way. |
| `reload_failed` | yes | The reload failed. The agent stays where it was and its binding is restored. |
| `auto_switch_off` | no | Automatic switching is off in Paseo Subscriptions. |
| `not_open` | no | The agent is closed, archived or gone. |
| `unsupported_provider` | no | This RPC supports only Claude and Pi. It refuses Codex, Grok and Antigravity even when `subscriptions.state` reports a new agent as `movable`. For Antigravity, use the Account menu. |
| `ineligible_target` | no | The account is missing, of another provider, an API key or paid stand-in (with or without paid API fallback), signed out, disabled, at its limit, at a quota maximum, or at a live model limit or model exclusion for the agent's model. Also returned when the account reached its limit while the agent reloaded and routing therefore kept the agent where it was. |
| `user_pinned` | no | The agent was pinned by the user, by `subscriptions.agents.account` or by `metadata["subscriptions.account"]` at creation, which pins a Claude or Pi agent if the named account can take it and is ignored otherwise. Release it with `subscriptions.agents.account` and `accountId: null` first. |
| `landed_elsewhere` | no | The reload worked, but routing opened the agent on another account, which `accountId` names. |

`accountId` in the reply names the account of the open session when the RPC answered, or is `null` if there is none. To check later, read `subscriptions.state`. There, `accountId` names the account the agent is routed to, and `pendingAccountId` the one it still runs on during a move (`null` once it has moved).

With `stopBackgroundWork: true`, the plugin stops the jobs that Paseo can stop before the answer is due, checks the agent again and reloads it, which ends the remaining jobs. If a turn starts, or a job that Paseo can stop is still running, it answers `waiting` and doesn't reload. For `moved` and `pending`, and for `ineligible_target` and `landed_elsewhere` once the agent has reloaded, `stopped` lists the jobs that the call or the reload stopped. Other replies list only jobs confirmed to have stopped, which don't start again. Work that belongs to the daemon, heartbeats included, continues through a reload, never blocks a move and is never stopped.

A completed move writes a `zerosub-switch` row with `reason: "near_limit"`, `outcome: "switched"`, `continued: false` and the destination in `to`. If the reload times out, the row has `outcome: "pending"` and the move happens when the session next opens. After a `pending` reply, the reload writes the `switched` row if it works. If it fails, the binding is restored without a row. `waiting` and `refused` write no row, except for `landed_elsewhere`, whose `switched` row names the account the agent opened on. Only moves that changed the account count toward the four switches in 10 minutes, `landed_elsewhere` included. If the call times out, or returns `pending` without a row, check `subscriptions.state` as above before you try again.

If the installed release answers that it doesn't know the method, keep the agent stopped or on its current account.

## Experimental: isolated browser profiles

Off by default (`experimental.isolatedBrowserProfiles: false` in plugin preferences). When enabled, `subscriptions.state` includes `isolatedBrowserProfiles: true`, and `subscriptions.login.start` prepares an isolated `0700` directory at `<dataDir>/browser-profiles/<sanitized-account-id>` up front (unless `useInAppBrowser: false` is passed).

While the sign-in runs, its `LoginView` entry in `subscriptions.login.start` and `subscriptions.state` (`logins[]`) includes:

- `url` (or `codeUrl` for code flows)
- `accountId` (pre-allocated account ID)
- `provider` (provider family, e.g. `claude`, `codex`)
- `browserProfileDir` (absolute `0700` profile path for the in-app browser's `--user-data-dir`)
- `useInAppBrowser: true`

When disabled, `provider`, `browserProfileDir`, and `useInAppBrowser` are omitted, and passing `useInAppBrowser: true` to `subscriptions.login.start` throws.

Completed accounts store optional `browserProfile: { enabled, profileDir, createdAt, lastUsedAt }` metadata (exposed on `AccountView`). Removing an account deletes its isolated browser profile directory.

RPCs:

- `subscriptions.accounts.browser_profile.open`: input `{ accountId, create? }`, output `{ accountId, provider, profileDir, exists, enabled, createdAt, lastUsedAt }`. Updates `lastUsedAt` when the profile exists; `create: true` requires `experimental.isolatedBrowserProfiles: true` and a subscription account.
- `subscriptions.accounts.browser_profile.reset`: input `{ accountId }`, output `{ ok: true, accountId, removed }`. Deletes the profile directory and clears saved `browserProfile` metadata without signing out the CLI login.

Server-side authenticated lookups use `runWithBrowserProfile` (`server/storage/browser-profiles.ts`) / `Service.withAccountBrowserProfile`: gated on `experimental.isolatedBrowserProfiles`, verified against account ownership and directory integrity, and redacted via `describeError` so raw cookies or tokens never reach logs or errors.

## The `zerosub-switch` timeline row

The outcome of a switch is a timeline row with `type: "plugin"` and `kind: "zerosub-switch"`. Its `version` is `SWITCH_ROW_VERSION`, currently 1, and doesn't depend on the RPC version. See [SwitchRowSchema](../shared/timeline.ts).

The fields of its `data` below have been stable since Paseo Subscriptions 1.0.0.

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
| `continued` | `true` means that Paseo Subscriptions sent a follow-up. That also happens on an ordinary switch that keeps the same conversation. |

Treat `detail` as display text only. A row with `reason: "exhausted"` and `outcome: "stayed"` means that no account in the source family could take over. A row with `reason: "limit"`, `outcome: "stayed"` and `allowLimited: true` means that the agent is pinned to that account past its limit, so Paseo Subscriptions left it there. No other row has `allowLimited`.

Expect unknown `reason` and `family` values and missing optional fields. The row's version increases only when a stable field is renamed, removed or changes its meaning.

## Who may call what

The Paseo daemon authenticates clients and calls these handlers. The plugin adds no check of the caller ([`SECURITY.md`](../SECURITY.md), [`THREAT_MODEL.md`](THREAT_MODEL.md) T1). The table shows what the handlers themselves enforce. It assumes a single operator: anyone who can reach the daemon can administer accounts, keys, proxies and imports. Do not expose the daemon to clients you trust less until it can tell the plugin who is calling.

| Entry point | Caller | Objects | Enforcement |
| --- | --- | --- | --- |
| Admin RPCs and the account button (`subscriptions.*`) | Authenticated daemon client (operator) | All accounts, homes, keys, proxies | Only the daemon's authentication. No RPC checks a role. Handlers check account and agent IDs against the registry and refuse those that are unknown or of the wrong family. |
| `subscriptions.accounts.vertex.save` | Authenticated daemon client (operator) | Path of the service account file, project, region and optional model shortcut | Checks the sign-in and saves the routing settings. The file's contents stay on the host. |
| `subscriptions.state`, `subscriptions.vertex`, `subscriptions.preview` | Authenticated daemon client (operator) | Account list, usage windows, routing simulation | Read-only. Secrets are never returned, only masked hints. |
| `subscriptions.plan` | Authenticated daemon client (operator) | One account's renewal or budget plan | Sets or clears the named account's plan and refuses an unknown account. A budget needs a Claude or Codex API account. A renewal date needs a subscription, and is refused for an entry out of use while another has the same subscription. Clearing always works. No secrets involved. |
| `subscriptions.agents.account`, `subscriptions.agents.move_before_limit` | Another plugin or the operator | One named agent | Refuses an unknown or archived agent and an account that is of the wrong family, signed out, disabled or at its limit. `move_before_limit` refuses a pinned agent before it stops any background work. Removing the account an agent is pinned to ends the pin, brings back a CLI login paused for that account where that applies, and moves the agent off it. To end a pin without removing the account, use `subscriptions.agents.account` with `accountId: null`. |
| Agent creation `metadata["subscriptions.account"]` | Whoever creates the agent | The new agent only | Pins the new agent as `user` only when the named account can take it, and is ignored otherwise. |
| Usage-source `fetch` | Paseo daemon | One account ID | Returns only cached usage windows. An unknown ID reads as unavailable. |
| Lifecycle hooks (`agent.*`, settings) | Paseo daemon | The event's agent | Act only on the agent the daemon reports. No object comes from a client. |

A handler refuses whatever it doesn't recognize. An unknown account, agent or login ID throws or reads as unavailable, and a finished sign-in refuses further codes and cancellation. The plugin has one operator and no roles, tenants or objects per user, so there is no access between users to deny. What the handlers refuse is the wrong object, family or kind of account (subscription, API, Azure, Bedrock), and accounts that are signed out, disabled, at a limit or pinned. The tests are beside each handler, and those for the wrong kind and for finished sign-ins in `server/integration/authz-deny.test.ts`. Adding, removing, moving or signing out an account, and changing a key, credential, endpoint or proxy, is written to the daemon log with masked hints and no secrets. There is no separate audit store.

## Subscription browser and account bundles

- `subscriptions.accounts.browser.open` takes an account ID and optional allowlisted
  HTTPS URL. It returns the URL, whether an isolated browser launched, and a diagnostic.
- `subscriptions.state` can include `importableAuth`, a list of host Claude login
  summaries. `subscriptions.accounts.import_local` copies the detected login into
  a managed home and returns its account ID.
- `subscriptions.accounts.bundle.export` takes an account ID and returns a
  `bundle-manifest.json` object and base64 file contents in manifest order.
  `subscriptions.accounts.bundle.import` takes that bundle and optional
  `overwrite`. The manifest schema is `hexu.subscriptions.bundle@3`. Each entry
  specifies a relative path, byte length and SHA-256. Bundles support up to
  4,096 files and 32 MiB of file data.

Browser opening, credential import and bundle transfer require `daemon.manage`.
See [Moving accounts](migration.md#moving-subscription-accounts-between-hosts).
