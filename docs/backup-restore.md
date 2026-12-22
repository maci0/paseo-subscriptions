# Backup and restore

[All guides](../README.md#guides)

State lives on one host under `$PASEO_HOME/paseo-subscriptions/data/` (default `~/.paseo/paseo-subscriptions/data/`). The plugin keeps local snapshots; it does not replicate off-host. Copy `data/` (0600/0700) to a separate failure domain on your normal host-backup schedule for instance/zone loss. Without that copy, local snapshots only cover corruption and bad writes on the same disk.

## What exists, and what covers it

| State | Path under `data/` | Backup | Rebuildable without backup? |
| --- | --- | --- | --- |
| Registry | `state.json` | Snapshot per write in `backups/` (last 5 writes, last of 12 hours, last of 7 days; 24 max); auto-restored on missing/empty/invalid file, damaged file kept as `state.json.bad-<time>` | No: accounts, defaults, bindings, continuation links |
| API usage ledger | `api-usage.json` | Snapshot per write in `backups/` (`api-usage-*.json`, same tiers as the registry: last 5 writes, last of 12 hours, last of 7 days; 24 max); newest parseable restores a missing/corrupt file, damaged file kept as `api-usage.json.before-<time>` | No: month totals, budget spent, per-thread/session marks. Losing marks re-counts live sessions |
| Usage readings | `usage.json` | Snapshot per save in `backups/` (`usage-*.json`, same tiers as the registry); newest non-empty restores a missing/corrupt file | Mostly: cards blank until each provider re-reads |
| Pi login files | `pi-auth-*.json`, `pi-models-*.json`, `pi-settings-*.json` in `backups/` | Last 5 per file, written before each change | No restore path in code: copy back by hand (see below) |
| Main Claude settings | `~/.claude/settings.json` | Last 5 `claude-settings-*.json` in `backups/`, written before each proxy change; newest valid restores `env` on a corrupt file | Partial: hand-copy the newest backup over `settings.json` for non-env keys |
| Managed account homes | `homes/<family>-<id>/` (CLI stores, sessions, `azure.json`, `bedrock.json`, `settings.account.json`, Pi files); added Claude/Pi homes move out of `homes/` to `~/.claude-config/` or `~/.pi-config/` (or a chosen folder; see `claudeHomes`/`piHomes` in the registry) | Registry snapshots do not cover contents. Removed homes still in `homes/` move to `trash/<name>--<time>` for 7 days before deletion; homes moved out are kept (removing the account only unregisters it), so no trash window applies there. Each of `azure.json`, `bedrock.json`, `settings.account.json`, Pi's account file and a Claude home's `.claude.json` keeps its previous copy beside it (`<name>.before-<time>`, last 5) on every edit, and an unparseable file restores its newest kept copy on read (logged by path: a corrupt `zerosub.json` no longer reads as "no key, no proxy"; a heavily pruned home may lose identity in `.claude.json` to copies that age out between syncs) | No: sign-in again per account (Azure/Bedrock keys must be re-entered only if the home itself is lost). Homes outside `data/` need their own host-backup line: a `data/`-only copy restores the registry naming folders that aren't there |
| CLI login proxy / no-proxy record | `cli-login.json`, `cli-login-no-proxy.json` | Previous copy beside each file (`<name>.before-<time>`, last 5) whenever a new value is recorded; an unparseable file restores its newest kept copy on the next read that uses it (logged by path). The no-proxy record is read only on the next proxy write, and clearing against a corrupt record falls back to the current settings values | Re-set proxy in the UI |
| Per-account `.claude.json` | `<home>/.claude.json` in each Claude home | Previous copy beside it (`.claude.json.before-<time>`, 0600, last 5) before every plugin sync of shared MCP/projects and every API-key approval, fsynced; an unparseable file restores its newest kept copy on read (logged by path). Claude Code's own writes to it are not copied | Re-sign-in per account |
| Alert history | `alerts.json` | None | Yes: a lost file re-sends alerts still due |
| Host preferences | `$PASEO_HOME/plugin-settings/paseo-subscriptions/` (Paseo-owned) | None from this plugin | Re-set preferences |

Account homes outside `homes/` (external Claude/Pi folders) are yours: back them up with the host schedule. Conversation history stays in Paseo/CLI stores, not here.

Exclude `trash/` and every `*.before-*` file from the off-host copy: `trash/` homes are pending deletion (a restored copy whose name stamp is over 7 days old is purged at startup), and `*.before-*` copies are the local undo for the file beside them, not a second copy of it. The `backups/` snapshots and the live files are the copy that matters. Nothing prunes `backups/` beyond the tier counts above, so exclude it from a manual prune at your peril: the snapshots survive it. The drill covers `claude-settings-*` only when such a backup exists.

Generated files under `data/` (`bin/capture-url`, `launchers/`) are rewritten on demand and need no backup line.

## Objectives (local snapshots only)

- **RPO:** 0 writes lost to a crash for the registry, API ledger, readings and main-settings snapshots (each snapshot is fsynced with its file, so the backup itself also survives). An account's own secret files (`settings.account.json`, Pi's account file, the `mcpOAuth` entries in `.credentials.json`, and each Claude home's `.claude.json` on plugin syncs/approvals) are likewise fsynced on write, with the previous copy kept beside them; generated and shared home files are not, and are rewritten by the next sync. Homes as a whole: last host-backup copy.
- **RTO:** registry/ledger/readings auto-restore at startup (seconds). Homes: one host-backup restore plus re-sign-in for anything not copied.
- **Corruption window:** registry, ledger and readings PITR reach back 7 days (daily) / 12 hours (last 5 writes, then hourly/daily tiers). A mistake noticed later than that needs an off-host copy. A removed managed home is recoverable for 7 days from `trash/` (see below); before that, its secret files' previous copies are the only local undo.

## Restore

Keep both plugins off while restoring (`paseo plugin disable paseo-subscriptions`, stop the daemon if it rewrites state).

**Registry (auto):** delete or fix `state.json`; startup restores the newest valid snapshot and keeps the damaged file as `state.json.bad-<time>`. To roll back by hand to a point in time, remove `state.json` and rename every `backups/state-*.json` newer than the chosen one (for example append `.aside`), then start: renaming guarantees startup restores exactly the chosen snapshot, whereas copying it over would be re-validated and then overwritten by the next save's snapshot. Note restored fork records are dropped in favor of the file's own (see `recoveredForks` in `server/storage/state.ts`); OpenCode sources held are announced, not sent.

**Ledger/readings (auto):** startup loads the newest parseable snapshot when the file is missing/corrupt or empty. A corrupt `usage.json` is kept aside as `usage.json.before-<time>` before the next save; a corrupt ledger likewise. Hand restore: copy the chosen snapshot over the file. Note `ApiUsageStore.forget()` also keeps a pre-delete copy (`api-usage.json.before-<time>`), since its post-write snapshots no longer hold the removed account.

**Pi files / main settings (manual):** copy the newest `backups/pi-<kind>-*.json` back over Pi's file, or `backups/claude-settings-*.json` over `~/.claude/settings.json`. Proxies/keys in them are owner-only; keep the copy that way.

**Removed home (7-day window):** move `trash/<name>--<time>` back to the account's `home` path, then re-add/relink the account. If the home could not be moved to the trash, removal stops instead of deleting it, so it stays in place for the next cleanup pass; check the log line (`could not move … to the trash, so it wasn't deleted`) and fix `data/trash/` (it must be a directory) rather than deleting the home by hand. After purge (startup or next removal, for entries whose name stamp is over 7 days old), re-sign-in.

**Whole-host / off-host copy:** restore `data/` (and `plugin-settings/paseo-subscriptions/`, external homes) from your host backup, then start. Registry paths are absolute; a move to a new `$PASEO_HOME`/user breaks stored `home` paths: fix them or restore to the same paths.

**Migration rollback:** the pre-migration registry is `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json` (beside `data/`). See [Migration](migration.md).

## Copy routing settings to another host

Account routing settings move between hosts without secrets or homes. Disable the plugin on the target first, as for a restore.

```bash
bun run routing:settings -- export --out routing.json            # on the source host
bun run routing:settings -- import routing.json                  # on the target: preview
bun run routing:settings -- import routing.json --apply          # write it
```

Both take `--data-dir <path>` (default `$PASEO_HOME/paseo-subscriptions/data`). Per account the file holds provider, stored identity (email-based id, or the truncated key digest for API keys), label, priority, weight, model exclusions, quota maximums, disabled flag, renewal date or budget (not the amount spent), and whether it is the provider's default. It never holds keys, tokens, homes, proxies, account ids or Azure/Bedrock/Vertex settings. It does hold email addresses, so `--out` writes it `0600`; keep it that way.

Import validates the whole file first (`server/storage/routing-settings.ts`: at most 1 MiB and 500 accounts, no unknown fields, no `__proto__`/`constructor`/`prototype` keys; refused values are not echoed). It only updates accounts already on the target, matched by provider and identity: it never creates accounts or signs in. The JSON output lists `changes` (each field's `from`/`to`), `refused` fields the account can't take (budgets on non-API accounts, renewal dates on non-subscriptions, disabling a Pi account or the provider's last usable one, clearing a default without naming another), and `skipped` entries with no single matching account. The export leaves out accounts with no identity yet (never signed in) and accounts that share a sign-in with another, such as a CLI login and an added account on one subscription. It prints how many. A renamed Pi account's launcher keeps its old name until the plugin next writes launchers.

## Verify restore actually works

Automated (runs in `bun run test`): registry snapshot restore on missing/empty/invalid files, tiered rotation, and migration resume are covered in `server/storage/state.test.ts`; API ledger snapshot/restore in `server/usage/api-usage.test.ts`; the end-to-end drill in `scripts/restore-drill.test.ts`. Run the drill by hand against the live data directory (it copies to a temp folder, skips symbolic links, and changes nothing live):

```bash
bun run restore:drill            # or: bun scripts/restore-drill.mjs [--data-dir <path>] [--keep]
```

It deletes `state.json`, `api-usage.json` and `usage.json` in the copy and proves each restores from its newest readable `backups/` snapshot (registry, ledger and readings counts must all match the live counts, so an empty snapshot cannot pass against itself; the ledger and readings are re-saved from the restored content, as the next real save would); when `cli-login.json` has a kept copy it also corrupts that file in the copy and proves the reader restores the proxy from it; likewise, when `cli-login-no-proxy.json` has a kept copy it corrupts that file and proves clearing the proxy restores the pre-proxy no-proxy values from it. When `claude-settings-*.json` backups exist it corrupts a synthetic main settings file and proves `mainSettingsEnv` restores its env from the newest backup. Exit 0 = all restored, 1 = a restore failed, a snapshot (or a stated kept copy) is missing, 2 = usage error.

Manual drill, quarterly and after any storage change (a snapshot with no valid accounts restores as an empty registry that still passes this print, so check the count is the real one, not just non-zero output):

```bash
cp -a "${PASEO_HOME:-$HOME/.paseo}/paseo-subscriptions/data" /tmp/zerosub-drill
rm /tmp/zerosub-drill/state.json
bun -e 'import("./server/storage/state.ts").then(async ({StateStore}) => { const s = await new StateStore("/tmp/zerosub-drill/state.json").read(); console.log(s.accounts.length); })'
```

The count must match the live registry, and the copy's `state.json` must be rewritten from the newest snapshot. After the read, confirm a new `backups/state-<time>.json` has appeared: a restore that found no valid snapshot rewrites `state.json` empty and snapshots that instead. Or point a scratch `PASEO_HOME` at a copy of `data/`, remove `state.json` in the copy, start the plugin against it, and confirm accounts/defaults return and `state.json.bad-*` appears only for a damaged (not missing) file. Delete the drill copy after.

Host-loss drill is the off-host copy: restore `data/` on a second machine/user, confirm the registry loads, then re-sign-in accounts whose homes were not copied.
