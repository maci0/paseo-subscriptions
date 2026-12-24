# Changelog

All notable changes to Paseo Subscriptions are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project uses [Semantic Versioning](https://semver.org/).

Versioning in this project: changes to the `subscriptions.*` RPC surface, the
`subscriptions.state` view (`StateViewSchema.version`), the persisted registry
shape, or the `zerosub-switch` timeline row (`SWITCH_ROW_VERSION`) are breaking
when a stable field is renamed, removed, or changes meaning (see
[Plugin contracts](docs/contracts.md)). Raising the plugin version in
`package.json` is the release act; tag `v<version>` must match it and this
file must carry the matching heading before publishing. Migration across
majors: 1.x/ZeroSub and ≤2.7 installs migrate once via
[docs/migration.md](docs/migration.md) (pinned to v2.10.0, which first shipped
`--resume` recovery); 2.8+ installs upgrade in place. Only the latest release
receives security fixes ([SECURITY.md](SECURITY.md)).

## [Unreleased]

### Changed

- Development runs on Bun 1.5.0, and `bun check` replaces `tsc` for type checks.

### Fixed

- Record a limit on the account the agent really runs on. After the plugin was installed or reloaded, an agent kept open by a running turn or background work was recorded on its next account too early, so that account showed "Limit reached" with room left.
- With **Available quota**, count new agents only against limits an account has. After eight quick starts, an account without a 5-hour limit ranked as low as one with its week nearly used, and further agents went to that one.

## [2.28.0] - 2026-12-22

### Changed

- Usage alerts also fire when an account goes straight to its limit, name the time zone and skip hidden CLI logins.
- Saving a signed-out Bedrock account checks AWS again even when nothing changed, for example after `aws sso login`.
- The routing-settings export leaves out accounts that share a sign-in and prints how many, instead of failing.
- Command-line scripts share one argument parser, so `--help`, unknown options and exit codes behave the same in each.
- A Bedrock account can start sharing the default sessions folder after creation, from its card's link button.

### Removed

- Workarounds for Paseo before 0.21.1, which the plugin already required: reloading agents through the `paseo` CLI, reading Bedrock errors from completed turns, and hiding the account button without agent metadata.

### Fixed

Switching and routing:

- Keep the account picked while an agent's session is still opening.
- Read the saved preferences before starting or routing, so automatic switching that is turned off stays off after a restart.
- Stop moving idle agents, and stop reloading agents, once their account has room again or the plugin stops.
- Don't fork a stopped agent to another provider after it was archived or used again, and don't continue one by hand while it waits for permission or has a queued turn.
- Continue the agent after a banked reset when Paseo delivers the end of its turn twice.
- Keep a waiting move when its agent reopens during the check for ended sessions.
- Retry a Codex hand-off whose first attempt failed, also when the agent was renamed since. Titles no longer stack "(continued …)".
- Read a limit notice within a minute of the reset it names as that reset. It kept the account limited for another day.
- Read dated Codex resets such as "Sep 29th, 2026 3:45 PM". A Codex limit on one model no longer takes out the whole account.
- Leave Claude provider entries for AWS, Google Cloud and Mantle endpoints on their own sign-in.

Accounts and usage:

- A new key or region clears the old one's limit, for Anthropic, OpenAI, Azure and Bedrock accounts.
- Bedrock accounts accept a proxy, and one sharing the default sessions folder can stop.
- Count what subagents use in Bedrock totals. Don't charge a Codex thread's lifetime tokens again when it resumes after two months.
- Bring a CLI login back when the last account standing in for it is removed, or when it signs in to another subscription than the one it was paused for.
- Refuse an unknown Bedrock model field instead of clearing every model override.
- Send each usage alert once per window although providers shift its reset time by a few minutes, and keep the record when sending or saving fails.
- Save Pi's own key or proxy before Pi has ever run, and with a base URL stored with a trailing slash.
- Honor `NO_PROXY` when `no_proxy` is blank.

Files on disk:

- Keep a new proxy or key when a settings sync stops halfway.
- Rewrite `.claude.json` only when it changed, so its five kept copies stay useful.
- Remove Grok hooks and trusted folders from added accounts once they are gone from `~/.grok`.
- Copy large files whole and flush them before a home moved to another disk loses its original.
- Don't bring back the home of an account removed during a sync. Refuse line breaks in a homes folder.

Accounts screen:

- A sign-in keeps showing its result after the host forgets it, and a failed one offers **Change proxy**.
- Add, key and rename forms lock until the host answers and save once. Going back during an add no longer replaces the next form.
- Show why a per-account usage alert couldn't be saved. A finished action no longer clears another action's progress on the same card.
- Fast mode's end date follows your time zone in the button's label. Usage read slightly ahead of the device clock counts as fresh.

### Security

- Never link the CLI login's kept `.credentials.json` copies into added accounts, where a damaged file could be restored as the wrong sign-in.
- Remove secrets inside JSON text, and xAI, GitHub and temporary AWS keys, from logs and errors. A broken Pi `auth.json` is no longer quoted in the error.
- Bound the redaction patterns, which could stall the plugin for seconds on long unbroken output.

### Compatibility notes

- `subscriptions.state` (`StateViewSchema.version: 1`), the `zerosub-switch`
  timeline row (`SWITCH_ROW_VERSION: 1`) and the account registry keep their
  formats. Minimum Paseo is still 0.21.1 (`paseo-plugin.json` requirement
  `>=0.21.1`).

## [2.27.0] - 2026-12-21

### Added

- Show Antigravity consumer tiers when the CLI reports them. Refresh subscription plans and billing on sign-in, on manual refresh and during regular checks.
- Antigravity gateway API accounts: a Gemini-compatible gateway's base URL, API key and optional proxy, kept in the account's `gateway.json` (`0600`). A remote gateway needs `https://`. An explicit gateway default takes priority over balancing new agents ([docs](docs/api-accounts.md#antigravity-gateway-accounts)).
- Copy account routing settings to another host without secrets: `bun run routing:settings -- export`, then `import` to preview and `import --apply` to update matching accounts. See [Backup and restore](docs/backup-restore.md#copy-routing-settings-to-another-host).
- Per-window usage history: account cards forecast the limit from the recent burn rate (`%/h`), and the account view model carries `burnPerHour` and `runsOutAt`.
- Notify once per usage window when an account reaches its alert threshold (85% by default, set per host and per account, or off), and once when a banked reset expires within a day or a renewal is tomorrow. Sent alerts are kept in `data/alerts.json`, so restarts do not repeat them.
- Show an estimated Claude renewal date, read from the profile Paseo Subscriptions already fetches, on cards without a user-entered renewal and in **Plan → Next actions**. A date you enter takes precedence.
- Read ChatGPT and Grok renewal dates, the plan at renewal or a cancellation, and the ChatGPT monthly list price from the providers' billing endpoints with each account's own sign-in, shown compactly on the card. Grok Build logins (unified binary) read the billing cycle end from `api2.cursor.sh` plan info, the call the binary makes itself.

### Changed

- Billing reads initially raised the raw client budget to 439,500 bytes (439,411 measured) with gzip at 95,500.
- **Breaking: Cursor accounts are Grok accounts.** grok 2.0 installs `cursor-agent`,
  `agent` and `grok` as one binary (`--version` reports `[unified]`) whose login
  lives in `GROK_HOME`. The `cursor` family is gone from the registry,
  `subscriptions.*` RPC inputs and `subscriptions.state`. On load, the registry
  merges the Cursor CLI login into Grok's, and an added Cursor account into the
  Grok account with the same user and team (keeping the Grok account's settings,
  taking priority, weight, quota maximums and plan only where it has none). Any
  other Cursor account becomes a signed-out Grok account with a new home, and its
  card asks for a Grok sign-in. Old Cursor homes enter cleanup. Saved timeline rows
  and tile order read `cursor` as `grok`.
- A full Grok weekly report (`grok usage --json`) limits the account until its reset, so new Grok agents go to another Grok account with room. Existing Grok conversations stay on their account.
- A provider running `cursor-agent`, `agent` or `grok` with `acp` (Paseo's `cursor`
  catalog entry) routes as Grok once `--version` reports `[unified]`, so its
  sessions get the chosen account's `GROK_HOME` and `GROK_AUTH_PATH`.
- Raise the client gzip budget to 96,600 bytes (measured 96,543; raw 441,193 stays under 441,200) for reading saved Cursor timeline rows and tile order as Grok's.
- A refused account removal stays in the Remove dialog and lists each conversation blocking it on its own line, by title (or as untitled) with its agent ID, up to 10.

### Fixed

- Run registry, ledger and usage recovery in one isolated process and verify the restored counts on disk.
- Detect Claude downgrades when the profile omits the plan name. Discard old quota readings on plan changes while preserving user limits, reset claims and turn refusals.
- Match billing to the current workspace or sign-in. Distinguish plan changes and cancellations from renewals on cards and in reminders. A manual renewal replaces the provider date and note.
- Recognize monthly spend refusals returned as HTTP 429 errors.
- Stop paging through every archived agent on each prune and at startup. Only open agents are listed; recorded others are looked up by ID, at most 200 a pass, each at most once a day while Paseo still has it.

### Security

- With grok 2.0's unified binary, added Cursor accounts were not isolated: their
  `XDG_CONFIG_HOME` is ignored, so their status and sessions used the daemon's
  `~/.grok/auth.json` login. Fixed by the merge above; added Grok accounts also blank
  `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN` and `CURSOR_CONFIG_DIR`.

### Compatibility notes

- Minimum Paseo is still 0.21.1. Desktop and mobile clients require 0.20.2 or newer.

## [2.26.0] - 2026-12-16

### Fixed

- Prevent accidental paid defaults and stale routing after a login is disabled or a one-time pick is canceled. Editing prices preserves provider refusals.
- Honor the last full account window, skip expired resets and recheck automatic reset settings before spending. A live usage refresh can resolve a lost reset reply after ten minutes.
- Update semver to 7.8.6 and verify version-specific overrides during install checks.

### Compatibility notes

- Minimum Paseo is still 0.21.1. Desktop and mobile clients require 0.20.2 or newer.

## [2.25.0] - 2026-12-13

### Added

- Drag account tiles to reorder them without changing routing priority.
- Connect a Vertex AI service account for Claude, Antigravity or Pi. Optionally use it for Vertex models in OpenCode.

### Fixed

- Fix `Invalid URL` when Paseo loads the server bundle during installation.
- Protect active and queued turns during account changes. Ignore late limits after a login or project changes.
- Check model limits before spending a banked reset. Preserve credit and reset details across failed refreshes.
- Keep provider credentials, proxies and custom account homes separate during switches and edits.
- Preserve usage totals and migration progress after interrupted writes.

### Compatibility notes

- Minimum Paseo is still 0.21.1. Desktop and mobile clients from 0.20.2 can see the plugin again.

## [2.24.0] - 2026-12-13

### Fixed

- Sync registry snapshots to disk and exercise settings recovery in the restore drill.
- Keep Pi launcher environment updates atomic with proxy edits.
- Redact identity IDs and secret echoes in CLI errors. Report failures during egress checks, locking and cleanup.
- Fetch full Git history in CI so the history guard can check the parent commit.

### Changed

- Trim duplicate client bundle strings and require a seven-day minimum age for new dependencies.

### Compatibility notes

- Minimum Paseo is still 0.21.1.

## [2.23.0] - 2026-12-13

Changes since the 2.22.0 changelog pin (`4be4334`). No RPC was renamed or
removed and no stable `subscriptions.state` or timeline-row field changed
meaning, so `StateViewSchema` stays at version 1 and `SWITCH_ROW_VERSION`
stays at 1. The tightenings below reject or drop inputs that were previously
accepted; treat them as breaking for setups relying on those inputs.

### Breaking changes

- **Budget-plan zones must be named zones.** `subscriptions.plan` now rejects
  a fixed offset (`+02:00`) or an unknown zone for a budget plan; use an IANA
  name such as `Europe/Berlin` or `UTC`. Previously any non-empty zone string
  was accepted. (`c18d643`)
- **Out-of-range usage readings are dropped.** Provider usage windows with
  `usedPercent` below 0 or above 100 no longer appear in
  `subscriptions.state`, and `AccountViewSchema.usedPercent` is bounded to
  0–100 (was unbounded). Before: a 250% window was shown and parsed; after:
  the window is omitted. (`4ae7576`, `5b053d2`)
- **Damaged-registry salvage drops duplicate accounts.** When the persisted
  registry holds two accounts with the same id, or the same non-null home,
  the first wins and later ones are dropped (previously both were kept and
  shadowed each other in lookups). References to accounts that were not
  kept are dropped too: agent bindings, live sessions, home moves, paused
  CLI-login entries, family defaults (reset to none) and next-agent picks
  naming a missing account no longer survive a damaged-registry load
  (`cc18b5a`). Stale limit fields (`limitKind`, `limitedAt`, `limitSource`)
  beside a missing or unparsable `limitedUntil` are cleared on load.
  (`4811d8e`, `2ff0e4c`, `cc18b5a`)
- **Invalid numeric usage data is rejected or dropped.** Beyond the
  `usedPercent` bound above, provider values that were previously unbounded
  now parse strictly or are omitted: window `minutes` must be finite and
  positive, reset `available` a non-negative integer, credit `balance` and
  extra-usage `spend`/`limit` finite and non-negative, token counts finite
  and non-negative, API month `month` must match `YYYY-MM` and `uncounted`
  a non-negative integer (`cc18b5a`). A reading carrying a negative balance
  or a fractional reset count that older builds displayed will now fail to
  parse as that field.
- **Account labels and Bedrock regions now refuse invisible format
  characters**, extending the 2.22.0 control-character tightening:
  `hasControlCharacter` (used by the rename, `…api.add`, `…azure.add` and
  `…bedrock.add` label checks and the Bedrock region check) also rejects
  C1 controls, bidi controls, zero-width spaces, BOM/word-joiner and soft
  hyphen (zero-width joiners/non-joiners that join letters still pass). A
  label pasted with such a character inside it is now refused instead of
  stored. (`52587dc`)
- **Pinned agents are refused before any background work is stopped.**
  `subscriptions.agents.move_before_limit` with `stopBackgroundWork: true`
  on a user-pinned agent returns `refused`/`user_pinned` with nothing
  stopped; previously the pin was checked only after eligible background
  jobs had already been stopped. (`718a034`)
- **Unreadable account settings fail closed.** Setting a proxy or an API
  base URL/key now throws (`… settings couldn't be read, so its proxy
  couldn't be checked`) when that account's settings file cannot be read,
  instead of proceeding on an unchecked proxy reading; the same check
  gates handing the CLI login a new proxy. (`13e015c`)
- **Cursor and Antigravity sign-in URLs with embedded credentials are
  refused**, extending the 2.22.0 allowlist tightening: a URL matching the
  host pattern but carrying user-info (`https://accounts.google.com@evil…`)
  no longer surfaces as a sign-in link. (`20b4a4e`, `a5affca`)
- **`SOURCE_DATE_EPOCH` must be numeric when set.** `bun run sbom` and the
  fuzz harnesses now exit 1 on a non-numeric value instead of ignoring it.
  (`e39e446`)
- **Saved preferences with an unknown key are refused.** The preferences
  schema is now strict (`z.strictObject`): a settings file naming a key the
  plugin no longer defines fails validation instead of being silently
  ignored and falling back to defaults. (`6d7ab53`)
- **Finished or unknown sign-ins can no longer be cancelled or given a
  code.** `subscriptions.login.code` and `subscriptions.login.cancel` now
  throw `That sign-in is no longer available.` for a finished or missing
  `loginId`; previously cancelling a finished or missing login returned its
  canceled view or `null`. (`7c749a4`)
- **Registry validation now refuses orphan references.** A stored default,
  next-agent pick, paused CLI-login entry, or home move naming an account
  that is not in the registry — or an account with an empty id — fails
  `StoredStateSchema` and falls back to salvage/snapshot instead of loading
  and being followed by routing (previously such a registry loaded as-is).
  (`03d65a7`)
- **User-typed proxy and base URLs refuse traversal and control characters.**
  `normalizeProxy` (`server/runtime/proxy.ts`) now rejects a proxy containing
  whitespace or C0/DEL control characters; `normalizeBaseUrl`
  (`server/storage/homes.ts`) now rejects a base URL whose path contains a
  `..` segment or `%2e`, or whose trimmed input carries a bare `?`/`#` the
  WHATWG parser would drop. Previously both were accepted and canonicalized;
  a stored base URL with `..` could escape its path when Pi resolved request
  paths against it. Re-enter such a proxy or base URL without the offending
  characters. (`4223915`)
- **Symlink aliases are refused in import and home paths.** Importing a
  provider CLI home or checking a stored home path now refuses a path whose
  canonical path differs from the spelled path (a symlink alias), instead of
  following it. Point at the real path directly. (`1558bb7`)
- **Model limits are enforced on allowLimited pins and reload.**
  `subscriptions.agents.pin` with `allowLimited: true` no longer overrides a
  model's per-account limit setting: the pin is refused, and a stored pin
  that no longer fits is dropped on registry load instead of being followed.
  Reloading an account re-checks the model's limit and refuses when it is
  exceeded. Before: `allowLimited: true` lifted the model limit; after: it
  only lifts the quota ceiling in the 2.22.0 entry below. (`2e43068`)
- **`pausedFor` must reference a kept account.** A stored account whose
  `pausedFor` names a missing account (or itself) fails registry validation
  and falls back to salvage, where the reference is cleared; a registry
  written by this tree with a dangling `pausedFor` no longer loads as-is.
  (`1f827de`)
- **Sign-in children are time-bounded and their errors surface.** Provider
  sign-in processes now run under a timeout; a sign-in that previously hung
  or failed silently now reports the child's error. (`979988d`)
- **`restore:drill --keep` prints its kept path to stderr.** The line moved
  from stdout to stderr, matching the sibling CLI contract: stdout carries
  only the report, diagnostics go to stderr. Scripts reading stdout for the
  kept path should read stderr instead. (`72344f3`)
- **Every `subscriptions.*` RPC input now refuses undeclared fields.**
  All inputs in `shared/rpc.ts`, `shared/planning.ts` and
  `server/rpc-move.ts` are `z.strictObject`: a request carrying a field the
  RPC does not declare (for example `kind`, `home` or `signedIn` on an
  account update) is refused instead of silently stripped. Remove
  undeclared fields from callers; declared fields are unchanged.
  (`4da3891`)
- **Direct provider fetches refuse redirects.** `cappedFetch`
  (`server/runtime/proxy.ts`) now uses `redirect: "error"` on the direct
  path, so a 3xx fails instead of following to a new host with credential
  headers or a POST body; the tunneled path already returned 3xx untouched.
  Providers whose endpoint redirects will now surface an error instead of
  a followed response. (`b062be3`)
- **Flag-shaped stored Bedrock profile names are refused at read.**
  `readBedrockAccount` (`server/providers/bedrock.ts`) and generated
  Bedrock settings now reject a `profile` that is not
  `^[\w.+@=,-]{1,128}$` (for example `--endpoint-url=…`) with `names no
  usable profile` instead of passing it to a later `aws` call as a flag.
  Re-enter the profile without flag characters. (`0530fd8`)
- **A damaged external registry or ledger is no longer overwritten.**
  When the warm cache finds `state.json` / the API-usage ledger changed
  externally to unparsable or invalid content, `StateStore.update` /
  `ApiUsageStore` writes now throw (`changed externally … refusing to
  overwrite it`) instead of clobbering it from stale cache; a cold load
  still salvages/restores it as before. (`70dd193`)
- **Uninstall now deletes the plugin `bin/` folder too.** The documented
  uninstall (`docs/privacy.md`) removes
  `$PASEO_HOME/paseo-subscriptions/bin` (mirrored Claude scripts pointing
  into deleted homes) alongside `data/`; the pre-migration backup beside
  `data/` must be deleted by hand. Previously only `data/` was removed.
  (`e691250`)

### Changed

- Unreadable storage is surfaced instead of silently treated as empty or
  absent: non-ENOENT read failures are logged/thrown, failed usage saves are
  retried, and damaged-registry keep-aside copies are bounded to the newest
  5. (`017213b`, `969afd0`)
- Account secret files keep the previous copy before rewrite, proxy
  passwords are masked in error text, and proxy tunnels are bounded.
  (`b11079a`, `c968095`, `4720642`)
- `bun run migrate --resume` reuses an identical pre-existing snapshot
  instead of failing when the snapshot already holds the same state.
  (`5e3a8bf`)
- Hand-offs are replayable from a pinned instant with seeded ids, nested
  hand-off wrappers are bounded, and redelivered turn-ended hooks are
  handled once. (`035edf9`, `20b4a4e`, `949c799`)
- Persisted account and sign-in ids are minted from the same seeded id
  source as hand-offs (still 12 hex characters in production), so a whole
  run replays byte-for-byte from one seed.
- `bun run sbom` now has strict CLI parsing (`--help`/`--version`,
  `--out=`/`-o` forms, duplicate and dash-path refusals, exit 2 on usage
  errors) and counts each lockfile package once; `bun run
  guard:context --history` also accepts `--history=<base>` and drops a
  surviving `--` separator. Scripts relying on the old free-form `sbom`
  argument handling should parse the strict form. (`f70bf8d`, `899537f`,
  `d6da1d2`)
- Toolchain pin tightened: `.nvmrc` and `engines.node` now pin Node
  `22.20.0` exactly instead of `22` / `>=22`; hosts on another Node 22.x
  patch are refused by the engine check instead of silently drifting.
  (`41065fd`, `8538a44`)
- Impossible provider times are read as unknown instead of rolled forward:
  `parseProviderTime` rejects dates that do not exist on the calendar
  (February 30, April 31) and out-of-range time fields, where `Date.parse`
  previously rolled them into the next month/day. Cooldown messages now
  name the instant in UTC. (`d5a9c0b`)
- Sign-in and credential changes are audited to the daemon log (proxy,
  Azure/Bedrock/API settings, with key hints only), and finished sign-ins
  refuse further codes or cancellation. (`7c749a4`, `c58a6f4`)
- Text is normalized at identity and ledger boundaries: Bedrock regions
  read case-insensitively, Codex account emails are trimmed before
  identity folding, API-usage model keys are NFC-folded, and handoff
  clipping spends its ellipsis within the length budget. (`c82b9e8`)
- Registry and usage-ledger loads are hardened: duplicate counted-message
  ids and uncounted turn keys in a damaged ledger file are loaded once,
  and swallowed errors (stale-lock removal, background-work listing,
  provider reads) are now logged instead of silenced. (`03d65a7`, `f7f7595`)
- Provider home and auth paths are centralized: `GROK_AUTH_PATH` and
  `CODEX_SQLITE_HOME` (blank means unset) resolve through
  `server/storage/paths.ts`, and Claude's credential store follows
  `CLAUDE_CONFIG_DIR` when `CLAUDE_SECURESTORAGE_CONFIG_DIR` is unset.
  (`6d7ab53`)
- `bun run sbom` records licenses per component version and deep-freezes
  its inventory before emission; a `sbom.cdx.json` generated by this tree
  carries the corrected per-version license annotations. (`dc19ee1`)
- Quota ceilings stay enforced past a reset until a fresh reading arrives:
  a capped account does not become eligible again on the clock alone.
  (`c81407e`)
- Handoff text neutralizes forged speaker lines, and handoff creates are
  keyed by the minted agent id. (`886a9f5`, `6461ecd`)
- Money and counts stay exact at large magnitudes, identity spellings are
  NFC-normalized and punycode-folded at the boundaries, and epoch units and
  deadlines are guarded. (`b1d9c61`, `32e0fa7`, `44a1037`, `fae7d81`)
- Persisted timestamps (snapshot and keep-aside copy names, recovery
  holds) are stamped from an injectable clock, so a replay from a pinned
  instant names them identically; production still uses the wall clock.
  (`9e13482`)
- Identity parts (org/workspace/user/team ids) fold like emails before the
  stored identity is built, and Antigravity usage groups NFC-normalize
  before the window id is minted, so a respelling cannot register a twin
  account or dodge a quota ceiling. (`c63c6b8`)
- Failed home cleanups hold the home like a live agent instead of deleting
  on it, unreadable API/proxy settings in the main-proxy and per-account
  proxy gates fail closed, and lost handoff sends are logged with the
  reservation kept; a failed Pi backup prune is logged, not fatal.
  (`b8db691`, `f08cafb`)
- The restore drill (`scripts/restore-drill.mjs`) now ships in the
  installed pack via `package.json` `files`, so installed users can run
  `bun run restore:drill` against the live data dir. (`e691250`)
- Cursor/Grok sign-in failure and start errors are redacted (emails,
  secrets, home dir) before reaching the UI/log. (`b062be3`)

### Fixed

- Keep the client within its existing size budget by reusing the UTC deadline.
- Prevent stale reset claims from spending a second reset.
- Preserve CLI error details and update the checkout and runtime setup steps in CI.

- Dependency audit gates: `scripts/package.test.ts` now fails if any direct
  or `overrides` pin floats (ranges/tags/off-registry specs) or the
  install-script allowlist widens beyond `esbuild`, and CI runs a
  `bun audit` advisory gate. The known moderate, dev-only transitive
  `glob` advisory (GHSA-c6wh-w8c3-cv3g, via react-native codegen) is now
  fixed by an exact `glob` 14.0.9 `overrides` pin instead of an allowlist,
  so the gate fails on any vulnerable package at any severity. CI also
  generates the CycloneDX SBOM (`sbom.cdx.json`), pins the npm registry
  in `bunfig.toml`, and the lockfile-integrity test fails if any package
  entry loses its sha512 hash or an off-registry spec appears.

- Banked-reset spend is persisted (`lastResetAt` on the stored account), so
  a restart within the reset grace cannot spend a second credit. The field
  is optional; registries written before it lack it and registries written
  with it load in older builds (unknown fields are stripped). (`a73a765`)
- Load and paging races no longer overwrite newer state; spawned process
  trees are killed on timeout and cancel; reset claims and uncounted notes
  are retry-safe; infinite Codex credit balances are rejected as cover.
  (`f9ae434`, `765b9f9`, `5e3a8bf`, `28f5e16`)
- Reset day, retry-date zone (zone-less `Retry-After` dates read as GMT),
  billing-zone handling, BOM/NFC/grapheme text boundaries, and per-turn
  digest/pruning bounds corrected. (`c18d643`, `fb27f7f`, `b975b96`)
- A banked-reset claim (`pendingReset` on the stored account) is persisted
  before the provider call, so a retry after a restart reuses the same
  dedup id instead of spending a second credit; cleared on a definitive
  reply. The field is optional and stripped by older builds. (`d92254d`)
- A missing provider adapter no longer reports a history-bearing agent as
  movable, and the model-fallback family list is shared between the
  preferences schema and the settings UI (`MODEL_FALLBACK_FAMILIES`).
  (`be755d2`)
- Personal data is kept out of log and CLI error text: account emails and
  home usernames are redacted, and proxy errors from provider CLIs are
  masked. (`1fe0169`)
- A persisted banked-reset claim id is honoured on retry even though the
  service stores it under its own `family|accountId` key, which never
  matched the Claude adapter's `organization|grant` key; a restart retry
  now reuses the persisted `request_id` instead of minting a new one and
  spending a second credit. (`973c8bf`)

### Compatibility notes

- Persisted data written by 2.22.0 reads in 2.23.0 and vice
  versa, except the salvage drops above for already-damaged registries.
  Minimum Paseo is still 0.21.1.

## [2.22.0] - 2026-12-13

### Breaking changes

- **Quota maximum now refuses every placement, with or without automatic
  switching.** Pinning an agent, setting a default, or spending a next-agent
  pick on an account at its quota maximum (`quotaCeilings`) now fails with
  `… reached its quota maximum. Raise it in Accounts or pick another account.`
  even when automatic switching is off; previously the ceiling only applied
  while automatic switching was on. `allowLimited: true` still does not lift
  it. New agents naming such an account (via `subscriptions.account`
  metadata or a pending next-agent pick) are passed over and routed normally
  instead of placed on it. Before: with `autoSwitch: false`, a pin/default/
  next-pick to a capped account succeeded. After: it throws. Raise the
  ceiling in Accounts or pick another account. (`1d8f319`)
- **Migration recovery file moved.** `scripts/migrate.ts` now writes the
  pre-migration registry snapshot to
  `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json` (beside `data/`,
  so uninstalling does not delete it) instead of
  `$PASEO_HOME/paseo-subscriptions/pre-migration-state.json`. A migration
  already run by 2.21.0 or earlier leaves its snapshot at the old path; read
  it there. New migrations refuse to start if either location already holds a
  snapshot. (`5b940f5`)
- **`bun run migrate` and `bun run guard:context` CLI output is now strict.**
  Success prints exactly one JSON object to stdout, diagnostics go to stderr,
  unknown/duplicate arguments exit 2 with usage on stderr, runtime failures
  exit 1, `--help`/`--version` print the script name and `package.json`
  version to stdout and exit 0 without touching Paseo or the filesystem.
  Scripts parsing the old free-form stdout will break; parse the JSON success
  document instead. (`1c5cad6`)
- **Account labels and Bedrock regions reject control characters.** The
  `subscriptions.accounts.rename`, `…api.add`, `…azure.add`, and
  `…bedrock.add` RPCs now reject labels containing C0 controls or DEL, and
  Bedrock `region` rejects them too. Labels are also NFC-normalized before
  the 40-character limit, so an NFD spelling and its NFC form are one label.
  (`47cc4c8`, `c443673`)
- **Provider sign-in URLs are allowlisted.** Sign-in links extracted from
  provider CLI output must now be `https:` URLs on the provider's own hosts
  (Claude, Codex/OpenAI, Grok) with no embedded credentials; look-alike hosts
  and user-info tricks are ignored. A sign-in URL on any other host no longer
  surfaces. (`c443673`)

No RPC was renamed or removed and no stable `subscriptions.state` or
timeline-row field changed meaning in this release, so `StateViewSchema`
stays at version 1 and `SWITCH_ROW_VERSION` stays at 1.

### Added

- `CHANGELOG.md` (this file) and version-consistency guard
  (`bun run release:check`): fails when `package.json`, `SECURITY.md`, this
  file, and the `v<version>` tag disagree. CI now runs Biome, typecheck, and
  tests on push and pull requests.
- Threat model (`docs/THREAT_MODEL.md`) and security policy (`SECURITY.md`):
  supported versions, reporting, and checked security claims.
- SBOM generator (`bun run sbom`): reproducible CycloneDX inventory from
  `bun.lock`.
- Removed account homes are trashed to `data/trash/` for a week before
  deletion, and usage stores are backed up before rewrite. Undo a mistaken
  removal by moving the folder back from `data/trash/`.
- `DEFAULT_PREFERENCES` derived from the preferences schema, so defaults
  cannot drift from validation.

### Changed

- Toolchain pinned exactly: `packageManager: bun@1.4.5`, `engines.bun: 1.4.5`,
  `engines.node: >=22`; devDependencies are exact-pinned and `zod` moved to
  `dependencies`. Installing with Bun older/newer than 1.4.5, or Node < 22,
  is now refused by the engine check instead of silently drifting.
- Weekly averages include disabled accounts; subscription limits are kept
  consistent across twin slots; quoted history no longer closes handoff
  prompt blocks.
- Parallelized sequential I/O loops, bounded caches, and pinned the client
  bundle budget in tests.

### Fixed

- Stale async writers no longer resurrect deleted usage readings; a usage
  ledger read error no longer silently discards the ledger.
- Next-agent picks are salvaged instead of dropped on transient errors;
  `__proto__` model names are counted as models; token units corrected.
- Sign-in failures surface the CLI exit instead of hanging, with form hints
  and save feedback; a deleted reading is no longer restored by a stale
  write.
- Text truncation is grapheme-safe (never splits a surrogate pair or
  combining sequence) and labels are stored NFC-normalized.

### Compatibility notes

- `subscriptions.state` (`StateViewSchema.version: 1`) and the
  `zerosub-switch` timeline row (`SWITCH_ROW_VERSION: 1`) are unchanged;
  pre-1.31.0 responses without `version` are still accepted as version 1.
- Persisted data written by 2.21.0 reads unchanged in 2.22.0 and vice versa,
  except the migration snapshot location above. Minimum Paseo is still
  0.21.1 (`paseo-plugin.json` requirement `>=0.21.1`).
