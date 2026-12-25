# Backup and restore

[All guides](../README.md#guides)

The plugin's state is on one host, under `$PASEO_HOME/paseo-subscriptions/data/` (`~/.paseo/paseo-subscriptions/data/` by default). Its snapshots are on the same disk, so they help only against corruption and bad writes. To survive the loss of the machine or its zone, include `data/` (0600/0700) in the host's own backups and store them somewhere that doesn't fail with it.

## What exists, and what covers it

| State | Path under `data/` | Backup | Can it be rebuilt without one? |
| --- | --- | --- | --- |
| Registry | `state.json` | A snapshot of each write in `backups/`: the last 5 writes, the last of each of 12 hours and of each of 7 days, 24 at most. A missing, empty or invalid file is restored automatically, and a damaged one is kept as `state.json.bad-<time>` | No: accounts, defaults, bindings, continuation links |
| API usage ledger | `api-usage.json` | A snapshot of each write in `backups/` (`api-usage-*.json`), kept as long as the registry's. The newest that isn't empty replaces a missing or corrupt file, and a damaged one is kept as `api-usage.json.before-<time>` | No: month totals, budget spent, marks per thread and session. Without the marks, open sessions are counted again |
| Usage readings | `usage.json` | A snapshot of each save in `backups/` (`usage-*.json`), kept as long as the registry's. The newest that isn't empty replaces a missing or corrupt file | Mostly: cards stay blank until each provider is read again |
| Pi login files | `pi-auth-*.json`, `pi-models-*.json`, `pi-settings-*.json` in `backups/` | The last 5 of each, written before each change | The plugin doesn't restore them. Copy one back by hand (see below) |
| Main Claude settings | `~/.claude/settings.json` | The last 5 `claude-settings-*.json` in `backups/`, written before each proxy change. If the file is corrupt, the newest valid one supplies `env`, with the proxy set last instead of the backup's | Partly: for keys other than `env`, copy the newest backup over `settings.json` by hand |
| Managed account homes | `homes/<family>-<id>/` (CLI stores, sessions, `azure.json`, `bedrock.json`, `settings.account.json`, Pi files). Added Claude and Pi homes move from `homes/` to `~/.claude-config/` or `~/.pi-config/`, or to a folder you chose (`claudeHomes` and `piHomes` in the registry) | See [Account homes](#account-homes) | No: sign in again for each account. Azure and Bedrock keys have to be entered again only if the home itself is lost |
| The CLI login's proxy and no-proxy record | `cli-login.json`, `cli-login-no-proxy.json` | The previous copy beside each file (`<name>.before-<time>`, the last 5) whenever a new value is recorded. A file that doesn't parse is restored from its newest kept copy when it is next needed, and the log names the path. The no-proxy record also holds the proxy with its password. It is read at the next proxy change and while `~/.claude/settings.json` doesn't parse. If you clear the proxy while the record is corrupt and has no readable copy, the current settings values are used | Set the proxy again in the app |
| Per-account `.claude.json` | `<home>/.claude.json` in each Claude home | The previous copy beside it (`.claude.json.before-<time>`, 0600, the last 5), flushed to disk before the plugin syncs shared MCP servers and projects or approves an API key. A file that doesn't parse is restored from its newest kept copy when it is read, and the log names the path. Changes that Claude Code makes aren't copied | Sign in again for each account |
| Alert history | `alerts.json` | None | Yes: without it, alerts that are still due are sent again |
| Host preferences | `$PASEO_HOME/plugin-settings/paseo-subscriptions/` (owned by Paseo) | None from this plugin | Set the preferences again |

Conversation history is in Paseo's and the CLIs' stores, not here.

### Account homes

Registry snapshots don't include what is in the homes.

- A home that is still in `homes/` moves to `trash/<name>--<time>` when its account is removed and is deleted after 7 days. A home that was moved out stays where it is, because removing the account only takes it out of the registry.
- Every edit of `azure.json`, `bedrock.json`, `settings.account.json`, Pi's account file or a Claude home's `.claude.json` keeps the previous copy beside it (`<name>.before-<time>`, the last 5). A `.before-` copy you named yourself is never removed, and read only when none of the plugin's parses.
- An `azure.json`, `bedrock.json` or `.claude.json` that doesn't parse is restored from its newest kept copy when it is read, and the log names the path. If the kept copies of `.claude.json` with the account's identity have been replaced by newer ones, the identity can be lost.
- A `settings.account.json` or Pi `zerosub.json` that doesn't parse is refused, with its path in the error, until you fix it or copy a kept copy over it. Check the proxy and key in that copy first, because it is from before the last change.
- Homes outside `data/`, external Claude and Pi folders included, need an entry of their own in the host's backups. If you copy only `data/`, the restored registry names folders that aren't there.

### What to leave out

Leave `trash/` and `*.before-*` out of the host's backups. Homes in `trash/` are waiting to be deleted, and a restored one with a time stamp over 7 days old is deleted at startup or at the daily check. `*.before-*` are local copies for undoing a change. Keep `backups/` and the live files. Nothing removes files from `backups/` beyond the numbers above.

The plugin rewrites the generated files under `data/` (`bin/capture-url`, `launchers/`) when it needs them, so they need no backup.

## Objectives (local snapshots only)

- **Data loss after a crash (RPO):** no write to the registry, API ledger, readings or main-settings backups is lost. The live ledger and readings files are flushed to disk, their snapshots aren't. The account secret files (`settings.account.json`, Pi's account file, and Claude's `.claude.json` on syncs and approvals) are also flushed, with their previous copies beside them. `mcpOAuth` entries in `.credentials.json` and the generated `settings.json` are flushed without a copy. The next sync rewrites other generated and shared files. For whole homes, you lose what changed since the last host backup.
- **Time to recover (RTO):** the registry, ledger and readings are restored at startup, within seconds. For homes, it takes a restore from the host's backup and a new sign-in for whatever wasn't copied.
- **How far back you can go:** snapshots of the registry, ledger and readings go back 7 days: the last 5 writes, then one per hour for 12 hours, then one per day. An older mistake needs a copy from the host's backups. Removed managed homes stay in `trash/` for 7 days. Before removal, only the previous copies of their secret files can undo a change.

## Restore

Turn both plugins off while you restore (`paseo plugin disable paseo-subscriptions`), and stop the daemon if something still rewrites the state.

**Registry, automatic.** Delete or fix `state.json`. Startup restores the newest valid snapshot and keeps a damaged file as `state.json.bad-<time>`.

**Registry, to a point in time.** Remove `state.json`, rename every `backups/state-*.json` that is newer than the one you want (append `.aside`, for example), then start the plugin. That restores exactly the snapshot you chose. Copying it over `state.json` would also bring back its old records of forks to OpenCode, while a restore drops those in favor of the file's own (see `recoveredForks` in `server/storage/state.ts`). The plugin lists chats whose fork was held back and doesn't send them.

**Ledger and readings, automatic.** Startup loads the newest snapshot that isn't empty when the file is missing, corrupt or empty. A corrupt `usage.json` is kept as `usage.json.before-<time>` before the next save, and a corrupt ledger likewise. To restore by hand, copy the snapshot you want over the file. `ApiUsageStore.forget()` also keeps a copy from before the deletion (`api-usage.json.before-<time>`), because later snapshots no longer have the removed account.

**Pi files and main settings, by hand.** Copy the newest `backups/pi-<kind>-*.json` over Pi's file, or `backups/claude-settings-*.json` over `~/.claude/settings.json`. They hold proxies and keys and only the owner can read them. Keep the copy that way.

**A removed home, within 7 days.** `trash/<name>--<time>` still has the account's files, such as the key in `azure.json` or `bedrock.json`. What you can do with it depends on the account:

- **Pi:** move the folder back to `homes/<name>` and add it with **Add → A folder set up already**.
- **A Claude subscription:** move the folder back to `homes/<name>`, sign in there (`CLAUDE_CONFIG_DIR=<that path> claude`, then `/login`) and add it with **A folder that's signed in already**.
- **Any other account:** adding it always makes a new, empty home. Sign in again, or enter the key from the old folder.
- **The old entry with its settings:** move the folder back and restore the registry snapshot from before the removal (see above). This also undoes every later change to the registry. The removal signed the account out, so sign in again unless it uses a key.

If a home couldn't be moved to the trash, the removal stops, and the home stays for the next cleanup. Look for the log line `could not move … to the trash, so it wasn't deleted` and fix `data/trash/`, which must be a directory. Don't delete the home by hand. The trash is emptied of entries over 7 days old at startup, daily and at each removal. After that, add the account again.

**A whole host.** Restore `data/`, `plugin-settings/paseo-subscriptions/` and external homes from the host's backup, then start. The registry has absolute paths. With a new `$PASEO_HOME` or user the stored `home` paths no longer match, so fix them or restore to the same paths.

**Undo a migration.** The registry from before the migration is `$PASEO_HOME/paseo-subscriptions/pre-migration-state.json` if you migrated with v2.10.0, as the guide does, or `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json` from 2.22.0. See [Migration](migration.md).

## Copy routing settings to another host

You can copy the accounts' routing settings to another host without their secrets or homes. Disable the plugin on the target first, as for a restore.

```bash
bun run routing:settings -- export --out routing.json            # on the source host
bun run routing:settings -- import routing.json                  # on the target: preview
bun run routing:settings -- import routing.json --apply          # write it
```

Both take `--data-dir <path>` (`$PASEO_HOME/paseo-subscriptions/data` by default).

For each account the file has the provider, the stored identity, label, priority, weight, model exclusions, quota maximums, whether it is disabled, the renewal date or budget (not the amount spent), and whether it is the provider's default. The identity is an ID based on the email address. For an API account it is the endpoint or base URL, region, AWS profile or Google Cloud project, with the truncated key digest. The file never has keys, tokens, homes, proxies, account IDs or an account's other Azure, Bedrock or Vertex settings. It does have email addresses, so `--out` writes it with mode `0600`. Keep it that way.

The import checks the whole file first (`server/storage/routing-settings.ts`): at most 1 MiB and 500 accounts, no unknown fields and no `__proto__`, `constructor` or `prototype` keys. It doesn't repeat refused values. It updates only accounts that are on the target already, matched by provider and identity, and never creates accounts or signs in. The JSON output has `applied`, `unchanged` (a count) and two lists:

- `changes`, with one entry per account. Its `fields` have `from` and `to`. Its `refused` names the fields the account can't take, with the reason: a budget on an account that isn't an API account, a renewal date on one that isn't a subscription, disabling a Pi account or the provider's last subscription in use, clearing a default without naming another, or enabling a CLI login while CLI logins are hidden.
- `skipped`, for entries that match no account or several.

The export leaves out accounts without an identity of their own (never signed in, or a Claude or Codex CLI login on an API key) and accounts that share a sign-in with another, such as a CLI login and an added account on one subscription. It prints how many.

## Verify restore actually works

These tests run with `bun run test`:

- `server/storage/state.test.ts`: restoring the registry when the file is missing, empty or invalid, and which snapshots are kept
- `server/storage/migrate.test.ts`: resuming a migration
- `server/usage/api-usage.test.ts`: snapshots of the API ledger and restoring them
- `scripts/restore-drill.test.ts`: the whole drill

Run the drill by hand against the live data directory. It copies the directory's files and `backups/` to a temporary folder, without account homes, Pi login backups or symbolic links, and changes nothing live.

```bash
bun run restore:drill            # or: bun scripts/restore-drill.mjs [--data-dir <path>] [--keep]
```

In the copy, the drill does the following:

- It deletes `state.json`, `api-usage.json` and `usage.json` and checks that each is restored from its newest readable snapshot in `backups/`. The numbers of accounts, of ledger totals, renewal dates and budgets, and of readings must all match the live ones, so an empty snapshot can't pass against itself. If the live ledger was emptied, the newest snapshot that holds something is restored. The ledger and readings are saved again from the restored content, as the next real save would do.
- If `cli-login.json` has a kept copy, it corrupts that file and checks that the proxy is restored from the copy.
- If `cli-login-no-proxy.json` has a kept copy, it corrupts that file and checks that clearing the proxy restores the no-proxy values from before the proxy.
- If there are `claude-settings-*.json` backups, it corrupts a made-up main settings file and checks that `mainSettingsEnv` restores its env, without the proxy, from the newest backup.

Exit code 0 means that everything was restored, 1 that a restore failed, a snapshot is missing or a kept copy can't be used, and 2 that the command was used wrongly. A ledger or readings file with neither a live copy nor a snapshot is skipped, and so is an empty readings file without a snapshot.

Do a manual drill every quarter and after any change to storage:

```bash
cp -a "${PASEO_HOME:-$HOME/.paseo}/paseo-subscriptions/data" /tmp/zerosub-drill
rm /tmp/zerosub-drill/state.json
bun -e 'import("./server/storage/state.ts").then(async ({StateStore}) => { const s = await new StateStore("/tmp/zerosub-drill/state.json").read(); console.log(s.accounts.length); })'
```

The count must be the live registry's. A snapshot without valid accounts is restored as an empty registry and still prints a number. The copy's `state.json` must have been written again from the newest snapshot, and a new `backups/state-<time>.json` must have appeared. Without a readable snapshot nothing is written.

You can also point a spare `PASEO_HOME` at a copy of `data/`, remove `state.json` in the copy and start the plugin with it. Accounts and defaults must come back, and `state.json.bad-*` must appear only for a damaged file, not a missing one. Delete the copy afterward.

To rehearse the loss of a host, restore `data/` on a second machine or user, check that the registry loads, then sign in again to the accounts whose homes weren't copied.
