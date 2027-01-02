# Migrate to Accounts

## From Subscriptions v2.8 and later

The preview and production plugin share the ID `accounts`. Uninstall the preview before migration. Save its `accounts-preview` data separately if needed. Move any preview settings folder at `$PASEO_HOME/plugin-settings/accounts` to a private backup outside the plugin directories. The migration refuses to merge existing installations.

1. Use the daemon host and its correct `PASEO_HOME`. Finish account moves and cleanup. Close browsers, launchers and agents using the old homes. On macOS move managed Claude homes to an external location with Provider setup first to retain Keychain access.
2. Disable the old plugin with `paseo plugin disable paseo-subscriptions` or `paseo plugin disable subscriptions` according to the installed ID. Back up the plugin data and settings privately.
3. In the v3 checkout run `bun install --frozen-lockfile`, then `bun run migrate --from-v2`. An interrupted move leaves `.accounts-v2-migration`. With both plugins still off, resume using `bun run migrate --from-v2 --resume`.
4. Install the standard checkout using `paseo plugin install .`. Check the account list, bindings and preferences. Update integrations to the `accounts` plugin and [new RPC names](contracts.md). Keep v2 disabled.

This moves the plugin directory and settings to `accounts`, updates managed paths in the current registry and saves `accounts-pre-v3-state.json` in the daemon home. Existing external paths remain unchanged. Old snapshots and external scripts can still reference old paths. Review them before restoring or running them.

## From ZeroSub or Subscriptions through 2.7

First migrate to v2.10 using the procedure below. Then follow the v2 migration above.


[All guides](../README.md#guides)

Migrate once on each daemon host, with Bun and the daemon's `PASEO_HOME` (`~/.paseo` by default). Finish sign-ins, account moves and cleanup first. On macOS, use **Provider setup** to move managed Claude homes out of the old data directory, which keeps their Keychain access.

## Upgrade

Leave existing sessions open. Don't start agents or change accounts during the switch. If your CLI is `paseo-bun`, use that instead of `paseo` throughout and set `PASEO_CLI=paseo-bun` for the migration command.

```bash
git clone --branch v2.10.0 --depth 1 https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile
paseo plugin disable zerosub
bun run migrate
```

Only after the migration succeeds, install the new plugin and reload your clients.

```bash
paseo plugin install git:maci0/paseo-subscriptions --ref v2.10.0
paseo plugin ls paseo-subscriptions
```

Check that the plugin is **running** and that account defaults, usage limits and **Account settings** are right. Keep `zerosub` disabled. Change integrations to [the new plugin ID and RPCs](contracts.md#upgrade-to-27).

## What moves

- The registry, managed homes, usage, backups, bindings and session records move from `$PASEO_HOME/zerosub` to `$PASEO_HOME/paseo-subscriptions/data`. External homes and `paseo-subscriptions/bin` stay in place.
- A directory link keeps the old absolute paths working for running processes and older backups. New sessions use the new paths. Agents need no restart.
- Host preferences are copied to `plugin-settings/paseo-subscriptions`. The migration writes a recovery snapshot with the new paths. It keeps the original registry at `$PASEO_HOME/paseo-subscriptions/pre-migration-state.json` (v2.10.0, which this guide runs) or, from 2.22.0, at `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json` beside that folder.

## Recovery

If a migration with 2.10 or later stops abruptly, keep both plugins off, wait for the process to exit, and run `bun run migrate --resume` from the same checkout and daemon home. The hard link `paseo-subscriptions/.migrating` keeps the original registry until the migration is complete. Never edit or delete it. The filesystem must support hard links.

The migration refuses to run while the old plugin is active, when the new one is installed or when the destination has conflicting data. It never merges registries. If it stops before moving data and there is no `.migrating` link, check that `zerosub` is still the original directory and, if needed, turn it back on with `paseo plugin enable zerosub`. After a successful move, repeat a failed install without running the migration again. Never run both plugins against the same accounts.

Versions before 2.22.0 wrote the pre-migration registry inside the plugin folder (`$PASEO_HOME/paseo-subscriptions/pre-migration-state.json`). 2.22.0 and later write `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json` beside that folder, so uninstalling keeps it. To recover a registry from 2.21.0 or earlier, stop both plugins, copy the old file over `data/state.json`, change any `home` path that points to the old `zerosub` directory, and start again. The migration doesn't pick that file up by itself.

## Moving subscription accounts between hosts

Close the account's browser and pause work using the account before exporting. Call
`accounts.bundle.export` with its account ID on the source daemon.
Pass the returned bundle as `bundle` to `accounts.bundle.import`
on the destination daemon. Both operations require daemon management access.
The destination preserves the account ID so a migration can restore account bindings
after importing the accounts. Replacing a matching managed account requires
`overwrite: true` and an unused destination home.

Bundles contain sensitive browser and CLI credentials. Use a trusted private transfer
channel and import bundles only from a trusted source. Browser and provider credentials
are copied in their existing format. Sessions protected by the original device or
operating-system keychain may require signing in again. Install the same browser on the
destination to reopen the profile. Browser caches, locks and extensions are omitted.
Shared folders referenced through symlinks must travel separately.

Use **Open Browser** to reopen the account's profile. Existing accounts create the
profile when first used. Set `HEXU_SUBSCRIPTIONS_BROWSER` to an executable name or
path on the daemon to override discovery. On a headless host the sign-in shows the
link so you can complete a supported device-code or manual flow.
