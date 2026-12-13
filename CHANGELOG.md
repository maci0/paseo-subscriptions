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
  shadowed each other in lookups). Stale limit fields (`limitKind`,
  `limitedAt`, `limitSource`) beside a missing or unparsable `limitedUntil`
  are cleared on load. (`4811d8e`, `2ff0e4c`)
- **Cursor and Antigravity sign-in URLs with embedded credentials are
  refused**, extending the 2.22.0 allowlist tightening: a URL matching the
  host pattern but carrying user-info (`https://accounts.google.com@evil…`)
  no longer surfaces as a sign-in link. (`20b4a4e`, `a5affca`)
- **`SOURCE_DATE_EPOCH` must be numeric when set.** `bun run sbom` and the
  fuzz harnesses now exit 1 on a non-numeric value instead of ignoring it.
  (`e39e446`)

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

### Fixed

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

### Compatibility notes

- Persisted data written by 2.22.0 reads in this unreleased tree and vice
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
