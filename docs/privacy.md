# Privacy and account removal

[All guides](../README.md#guides)

## Privacy and security

**Account settings** lists unlinked managed folders detected at startup. Compare them with backups before restoring accounts. The scan leaves files untouched.

- Credentials stay in CLI stores. The registry (`$PASEO_HOME/paseo-subscriptions/data/state.json`) records names, emails, plans, agent-to-account assignments and continuation links with timeline positions. Handoff text stays in agent histories.
- Each registry write creates a snapshot readable only by the owner in `$PASEO_HOME/paseo-subscriptions/data/backups/`. Retention keeps the last 5 writes and the last write in each of 12 recent hours and 7 recent days (24 files max). If the registry is missing, empty, invalid JSON or contains invalid entries (for example after a hand edit), Paseo Subscriptions restores the newest snapshot, saves the damaged file as `state.json.bad-<time>` and logs the recovery. The API usage ledger (`api-usage.json`) and usage readings (`usage.json`) keep snapshots in the same folder with the same retention tiers and restore the newest parseable one the same way. Removing an account moves its home to `data/trash/` for 7 days before deletion. Each edit to an account's own key/settings files (`azure.json`, `bedrock.json`, `settings.account.json`, Pi's account file) first keeps their previous copy (last 5) beside the file, and a corrupt `api-usage.json` is kept the same way when a snapshot replaces it. See [Backup and restore](backup-restore.md) for coverage, objectives and drills; snapshots are local — copy `data/` off-host for instance loss.
- Like Paseo's display and `/usage`, Claude usage queries Anthropic's usage endpoint with the account's current access token. If the request with extra-usage spend fails, retry once without spend to preserve the bars. Paseo Subscriptions never logs, stores or directly refreshes tokens. On manual refresh (↻ beside the title) or reset with an expired token, it runs `claude -p /usage` to let Claude Code renew the sign-in. Background renewal runs at most every 30 minutes per account and only after a recorded reset time or at a 5-hour or weekly limit. Codex usage comes from `codex app-server`.
- Grok usage runs only `grok usage --json` in the account home.
- Billing reads, every 30 minutes with the sign-in check: the ChatGPT access token in a Codex home's own `auth.json` goes only to `chatgpt.com` (`/backend-api/subscriptions`, `/backend-api/checkout_pricing_config/configs/<currency>`), the Grok access token in a Grok home's own `auth.json` only to `grok.com` (`/rest/subscriptions`), through the proxy that CLI would use. Redirects are not followed and tokens are never logged or stored. The renewal date, plan change and price are kept in memory only.
- Paseo Subscriptions reads no Cursor usage or tokens and never calls Cursor's dashboard API.
- Banked resets call the provider's reset endpoint with the account's sign-in after explicit confirmation or automatic-use opt-in.
- Removing an account moves its agents to the default. Once no agent is mid-turn on it, the plugin signs it out (`claude auth logout` / `codex` logout / `grok logout` / `cursor-agent logout`) and deletes its home. Abandoned sign-ins follow the same cleanup. After a restart interrupts sign-in, deletion requires the account to be signed out.
- Only homes recorded for cleanup during removal or sign-in can be signed out or deleted. A missing registry entry can indicate damage or a hand edit. Unused folders in `homes/` are left alone and logged at startup.
- External folders (including relocated Claude accounts and imported signed-in folders) remain yours. Removal preserves their sign-in, Keychain entry, files and terminal script. The dialog offers **Also sign it out**, off by default and unavailable for Pi and Claude API-key accounts whose keys live in the folder. If enabled, sign-out waits until no agent runs there and includes the Keychain entry. The folder and script stay. A subsequent signed-in reading counts as failure. After three failures, cleanup stops and leaves the folder as is. The CLI login folder and links to it are exempt from this sign-out.
- Azure OpenAI keys live only in `azure.json` in the account home and go only to the configured endpoint. See [Azure OpenAI accounts](api-accounts.md#azure-openai-accounts).
- Bedrock access keys, when present, live only in `bedrock.json` in the account home and go only to its sessions and the checking `aws` command. The form looks up the region on open, never at startup. See [AWS Bedrock accounts](api-accounts.md#aws-bedrock-accounts).
- Before removing an account, archive or continue its ChatGPT conversations elsewhere. They cannot move in place. Grok and Cursor conversations must be archived.
- The CLI login cannot be removed. To use the same Claude, ChatGPT, Cursor or Grok subscription in a separate folder, sign in again via **Add** under that provider. Claude also supports importing an already signed-in folder. The plugin pauses the matching CLI entry and routes new agents to the added account if the CLI entry was the default. Existing ChatGPT, Cursor and Grok conversations retain their original sign-in. Enabling either entry pauses the other. Removing the added account restores the CLI entry and its routing if the plugin paused it for that account and it still uses the same subscription.

## Uninstall

Remove added accounts from **Accounts** before uninstalling. For external Claude homes, select **Also sign it out** when offered if you want to remove the sign-in. Removal preserves external folders and scripts. Before deleting data, wait for managed-account cleanup and all sessions to finish. On migrated hosts, remove the old compatibility link only after verifying its target. The migration backup and terminal scripts stay outside `data/`. See [Privacy and security](#privacy-and-security).

`paseo plugin remove` keeps the plugin folder, so also delete the mirrored Claude scripts in `bin/` beside `data/` (generated scripts pointing into the deleted homes) and, on migrated hosts, the `paseo-subscriptions-pre-migration-state.json` backup beside it. Host preferences in `plugin-settings/paseo-subscriptions/` are Paseo-owned; check whether Paseo removed them and delete that folder if it remains. Terminal scripts in `~/.claude-config/` and `~/.pi-config/` stay, as above.

```bash
paseo plugin remove paseo-subscriptions
rm -rf "${PASEO_HOME:-$HOME/.paseo}/paseo-subscriptions/data" "${PASEO_HOME:-$HOME/.paseo}/paseo-subscriptions/bin"
```
