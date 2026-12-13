# Migrate from ZeroSub or Paseo Subscriptions through 2.7

[All guides](../README.md#guides)

Run once per daemon host using Bun and the daemon's `PASEO_HOME` (default `~/.paseo`). Finish sign-ins, account moves and cleanup first. On macOS, move managed Claude homes outside the old data directory through **Provider setup** to preserve Keychain access.

## Upgrade

Keep existing sessions open. Avoid starting agents or changing accounts during the switch. Use `paseo-bun` instead of `paseo` throughout if needed and set `PASEO_CLI=paseo-bun` for the migration command.

```bash
git clone --branch v2.10.0 --depth 1 https://github.com/maci0/paseo-subscriptions.git
cd paseo-subscriptions
bun install --frozen-lockfile
paseo plugin disable zerosub
bun run migrate
```

Only after migration succeeds, install the new runtime and reload clients.

```bash
paseo plugin install git:maci0/paseo-subscriptions --ref v2.10.0
paseo plugin ls paseo-subscriptions
```

Verify **running**, account defaults, usage limits and **Account settings**. Keep `zerosub` disabled. Update integrations to call [the new plugin ID and RPCs](contracts.md#upgrade-to-27).

## What moves

- The registry, managed homes, usage, backups, bindings and session records move together from `$PASEO_HOME/zerosub` to `$PASEO_HOME/paseo-subscriptions/data`. External homes and `paseo-subscriptions/bin` stay in place.
- A directory link preserves old absolute paths for running processes and older backups. New sessions use the new managed paths. Agents need no restart.
- Host preferences are copied to `plugin-settings/paseo-subscriptions`. Migration saves a recovery snapshot with the new paths and keeps the original registry at `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json`, beside (not inside) `data/` so deleting `data/` on uninstall does not destroy it.

## Recovery

If migration stops abruptly on 2.10+, keep both plugins off. Once the process has exited, run `bun run migrate --resume` from the same checkout with the same daemon home. The `paseo-subscriptions/.migrating` hard link preserves the original registry until migration completes. Never edit or delete it. The filesystem must support hard links.

Migration rejects an active old runtime, an installed new runtime or conflicting destination data. It never merges registries. If it stops before moving data and no migration marker exists, verify that `zerosub` is still the original directory and re-enable it with `paseo plugin enable zerosub` if needed. After a successful move, retry a failed installation without rerunning migration. Never run both plugins against the same accounts.

Before 2.22.0 the pre-migration snapshot was written to `$PASEO_HOME/paseo-subscriptions/pre-migration-state.json` (inside the plugin folder). 2.22.0 writes it beside `data/` as `paseo-subscriptions-pre-migration-state.json` so uninstall does not delete it. If you migrated with 2.21.0 or earlier, recover by hand: stop both plugins, copy that old file back over `data/state.json`, fix any `home` paths it still points at the old `zerosub` directory, and restart. Migration will not pick it up automatically.
