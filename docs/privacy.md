# Privacy and account removal

[All guides](../README.md#guides)

## Privacy and security

- Credentials stay in the CLIs' own stores. The registry (`$PASEO_HOME/paseo-subscriptions/data/state.json`) records names, emails, plans, which agent uses which account, and links between continued chats with their timeline positions. The text of a hand-off stays in the agents' histories.
- Each registry write saves a snapshot that only the owner can read in `$PASEO_HOME/paseo-subscriptions/data/backups/`. The plugin keeps the last 5 writes, the last write of each hour for 12 hours and the last of each day for 7 days, 24 at most. If the registry is missing, empty or invalid, the plugin restores the newest valid snapshot, keeps the damaged file as `state.json.bad-<time>` and logs the recovery. `api-usage.json` and `usage.json` have snapshots in the same folder, kept as long, and restore the newest that isn't empty.
- An edit to an account's key or settings file (`azure.json`, `bedrock.json`, `settings.account.json`, `.claude.json`, the Pi account file) or to the CLI login's proxy (`cli-login.json`, `cli-login-no-proxy.json`) saves the previous copy beside the file and keeps the last 5. So does restoring a corrupt `api-usage.json` or `usage.json`. Those copies, `backups/claude-settings-*.json`, `backups/pi-settings-*.json` and `backups/pi-auth-*.json` (the last 5 of each) still hold a replaced key or a cleared proxy, its password included, until you delete them.
- Snapshots are on the same host. Copy `data/` to another machine to survive the loss of this one. See [Backup and restore](backup-restore.md).
- Files named `.credentials.json.before-<time>` in Claude homes and `~/.claude` come from 2.28.0 and earlier, with **Share MCP sign-ins** on. They hold refresh tokens, signing out leaves them, and nothing reads them. Delete them by hand.
- **Account settings** lists managed folders without an account, found at startup. Compare them with your backups before you restore accounts. The scan doesn't change any file.

What each provider is sent:

- **Claude** usage comes from Anthropic's usage endpoint, asked with the current access token as Paseo's display and `/usage` do. If that fails, the plugin asks once more without extra-usage spend. It never logs, stores or refreshes a token itself. When the token has expired, a manual refresh (↻) or a reset runs `claude -p /usage`, so that Claude Code renews the sign-in. In the background it does this at most every 30 minutes per account, and only after a recorded reset or at a 5-hour or weekly limit.
- **Codex** usage comes from `codex app-server`.
- **Grok** usage comes from `grok usage --json`, run in the account home. Since grok 2.0, [Cursor's agent is Grok](providers.md#cursors-agent-is-grok) and uses the same account, usage and billing paths.
- **Antigravity**'s consumer tier is read by opening an empty `agy acp` session in a private temporary home, with telemetry and default customizations off. The session uses the desktop keyring or a temporary link to the account's token file. The plugin sends no prompt and removes the temporary home after the check.
- Billing checks run at sign-in, on a manual refresh and every 30 minutes, through the CLI's proxy, with the account's `auth.json`. ChatGPT's access token goes only to `chatgpt.com` (`/backend-api/subscriptions`, `/backend-api/checkout_pricing_config/configs/<currency>`). Unified Grok's `cursor::session` goes only to `api2.cursor.sh` (`/aiserver.v1.DashboardService/GetPlanInfo`), and an older Grok login's token only to `grok.com` (`/rest/subscriptions`). The plugin refuses redirects, never logs or stores the tokens, and keeps dates, plan changes and prices only in memory.
- Using a banked reset calls the provider's reset endpoint with the account's sign-in. That needs your confirmation, or **Use banked resets** turned on.
- Azure OpenAI keys are stored only in `azure.json` in the account home and go only to the configured endpoint. See [Azure OpenAI accounts](api-accounts.md#azure-openai-accounts).
- Bedrock access keys, if you use them, are stored only in `bedrock.json` in the account home. They go only to the account's sessions and to the `aws` command that checks them. The form looks up the region when you open it, never at startup. See [AWS Bedrock accounts](api-accounts.md#aws-bedrock-accounts).

## Remove an account

- Removing an account moves its Claude and Pi agents to the default account. Once no agent is in the middle of a turn on it, the plugin signs it out (`claude auth logout`, `codex` logout or `grok logout`) and moves its home to `data/trash/`, where it is deleted after 7 days. An abandoned sign-in is cleaned up the same way. If a restart interrupted the sign-in, its folder is deleted only once the account is signed out.
- The plugin signs out and deletes only homes that it recorded for cleanup when you removed an account or signed in. An account missing from the registry can mean damage or a hand edit, so unused folders in `homes/` stay and are logged at startup.
- External folders stay yours. That includes Claude and Pi accounts you moved out of `homes/` and signed-in folders you added. Removing such an account keeps its sign-in, Keychain entry, files and terminal script. **Also sign it out** (off by default) waits until no agent runs there and then signs out, Keychain entry included. The folder and script stay. The option isn't there for Pi and for Claude API-key accounts, whose keys are in the folder. If the account still reads as signed in afterwards, that counts as a failure, and cleanup stops after 3 failures. The CLI login's folder and links to it are never signed out this way.
- Before you remove a ChatGPT, Grok or Antigravity account, archive its conversations, because they can't move to another account. To carry on with a ChatGPT or Antigravity one, continue it on another account first. Until then the remove dialog stays open and lists up to 10 of them by title (or as untitled) with their agent IDs.
- You can't remove the CLI login. To use the same Claude, ChatGPT or Grok subscription in a folder of its own, sign in again with **Add** under that provider. For Claude you can also add a folder that is signed in already.

When an added account uses the same subscription as the CLI login:

- The plugin pauses the CLI login's entry, also when a later sign-in in a terminal makes the two match. If the CLI login was the default, new agents go to the added account. Existing ChatGPT and Grok conversations keep their original sign-in.
- Enabling either entry pauses the other.
- If the one in use signs out, the paused one takes its place, except a hidden CLI login. A CLI login on an API key takes it only when the provider has no other subscription account in use.
- A CLI login that switches to an API key no longer pauses the added account. If the CLI login itself was paused, it stays so until you enable it or no other subscription account is in use.
- Removing the added account brings back the CLI login's entry and its place as the default, if the plugin paused it for that account and it still uses the same subscription.

## Uninstall

Remove added accounts in **Accounts** before you uninstall. For an external Claude home, select **Also sign it out** if you want its sign-in removed too. The folder and its script stay. Wait until the cleanup of removed accounts and all sessions are finished before you delete data. On a migrated host, remove the old compatibility link only after you have checked where it points. The migration backup and the terminal scripts are outside `data/`.

`paseo plugin remove` keeps the plugin's folder. Delete these yourself:

- the copies of the Claude scripts in `bin/` beside `data/`, which point to the deleted homes
- on a migrated host, the original registry, `$PASEO_HOME/paseo-subscriptions/pre-migration-state.json` or `$PASEO_HOME/paseo-subscriptions-pre-migration-state.json`
- `plugin-settings/paseo-subscriptions/`, if it is still there. Paseo owns these host preferences and may have removed them.

Terminal scripts in `~/.claude-config/` and `~/.pi-config/` stay.

```bash
paseo plugin remove paseo-subscriptions
rm -rf "${PASEO_HOME:-$HOME/.paseo}/paseo-subscriptions/data" "${PASEO_HOME:-$HOME/.paseo}/paseo-subscriptions/bin"
```
