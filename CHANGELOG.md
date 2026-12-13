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
