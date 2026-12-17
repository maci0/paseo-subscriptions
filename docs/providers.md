# Additional providers

[All guides](../README.md#guides)

- [Pi accounts](#pi-accounts)
- [Grok accounts](#grok-accounts)
- [Cursor accounts](#cursor-accounts)
- [Antigravity accounts](#antigravity-accounts)
- [Other harnesses and host usage](#other-harnesses-and-host-usage)

Provider profiles use their configured logins when their `env` sets `HOME` or `USERPROFILE`, including settings inherited from the base provider.

## Pi accounts

Install [Pi](https://github.com/earendil-works/pi) on the daemon host to show the Pi section. Its first card uses the CLI login from `~/.pi/agent` or the daemon's `PI_CODING_AGENT_DIR`. The plugin creates that directory and its `sessions` subdirectory if sharing needs them. It edits CLI files only when you change the key or proxy from the card. With a proxy set, it configures agents as below and checks the IP Anthropic sees. Otherwise agents use Paseo's usual settings. Scripts and other external folders require an added account. Select **Add** under Pi.

- **Anthropic API key**, sent as `x-api-key`.
- **Base URL** (optional): a gateway that speaks Anthropic's API. Empty uses `https://api.anthropic.com`, even when Pi's own `models.json` sends Anthropic's requests somewhere else.
- **Proxy** (optional) routes all agent requests, including other providers. Edit it with the card's globe button. The card shows the IP Anthropic sees (for example `IP: 203.0.113.7 (US)`) by fetching Anthropic's `cdn-cgi/trace` through the proxy on add, proxy change and every 30 minutes. Check the CLI login only with a proxy and no Anthropic redirect in `models.json`. Skip added accounts with a custom base URL.

Select Pi accounts via the account button, `/account` or the default. Pi moves agents in place by reopening the session file on the other key. Any Pi account, including the CLI login, may bill per use, so Paseo Subscriptions never automatically routes agents onto Pi accounts. "Balance new agents" leaves new Pi agents on the default and agents with refused keys stay until you pick another account. Pi reports no usage, so its accounts have no usage bars, banked resets or automatic switching. They never fork to another provider.

The CLI login card's key button updates the Anthropic key in `auth.json` (`anthropic`, replacing any Anthropic `/login` sign-in) and the base URL in `models.json` (`providers.anthropic.baseUrl`). Its globe button sets `httpProxy` in `settings.json`. Terminal `pi` reads these files too.

- For Paseo agents, set `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` ahead of daemon proxy settings. Set `no_proxy`/`NO_PROXY` to the inherited list minus `*` and anything bypassing the proxy for Anthropic, plus `localhost`, `127.0.0.1` and `::1`.
- If any CLI login credential would traverse the proxy over plain `http://`, pass no proxy variables and let Pi apply `httpProxy`. Refuse proxy changes that would expose Anthropic or other providers' keys or sign-ins from `auth.json`, `models.json` (parsed with comments as Pi does) or the environment, at the provider's or model's base URL.
- Follow symlinks and preserve unrelated file content under Pi's lock. Back up each original to `$PASEO_HOME/paseo-subscriptions/data/backups/` (last five per file, owner-readable only). Files containing keys or proxy passwords are owner-readable only. Empty key fields keep the saved key, which can go only to its existing base URL.

How it works:

- Added agents get their own `PI_CODING_AGENT_DIR`, created in `$PASEO_HOME/paseo-subscriptions/data/homes/pi-<id>` and moved to `~/.pi-config/pi-<account>` beside the terminal script. Set `ZEROSUB_PI_DIR` on the daemon to change the default. The folder button under Pi accounts moves accounts to another folder one at a time.
- Move a folder only if no Pi process uses it as `PI_CODING_AGENT_DIR` (check `ps -E` on macOS, `/proc` on Linux), no agent routed there in the last 30 seconds and no plugin operation is active on it. Sessions and plugin operations do not wait for moves. If either starts during a move, roll back and retry on a later check. After a saved move, new sessions use the new folder. If the folder is absent at both paths, open on Pi's CLI login to avoid using the account without its proxy. Record moves first so the next check can finish or undo them after restart. If Pi recreates the old folder (for example via the old script) and blocks rollback, the next check completes the move to the folder holding the key and leaves the recreated one for manual deletion.
- Link the CLI login's settings, extensions, skills, prompts, sessions and other entries except `auth.json`, `models.json` and the model catalog cache (`models-store.json`).
- Store the managed key, base URL and proxy in owner-only `zerosub.json`. The registry stores only a short key hash.
  - Generate `auth.json` from the managed Anthropic key and the CLI login's API keys for other providers. Keep subscription sign-ins (`/login`, OAuth) and their models on the CLI login because independent refreshes would invalidate the copied tokens. Pi expands `$NAME` and executes keys starting with `!`, so escape literal keys (`$` as `$$`, leading `!` as `$!`).
  - Pi prefers stored keys to environment keys. Also blank `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_OAUTH_TOKEN` to keep daemon credentials from the account endpoint. Blank `ANTHROPIC_CUSTOM_HEADERS` because the SDK sends them on every request and an `x-api-key` header can replace the key. Blank `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID` so Pi cannot obtain a federation token when no key resolves.
  - Generate `models.json` from the CLI login's file using the account's Anthropic base URL. Remove other Anthropic keys and headers and per-model `baseUrl` and `headers` overrides so no model sends the account key to the CLI login's endpoint.
  - Regenerate both files every 30 seconds and before session open. Do not edit them or run `/login` in the managed directory.
- Share the CLI login's project sessions (`~/.pi/agent/sessions/--<project path>--`) via `PI_CODING_AGENT_SESSION_DIR` unless the daemon, provider `env` or Pi settings already specify a sessions folder. The provider’s environment takes precedence over the daemon’s. Pi settings include its global file and the project’s `.pi/settings.json`. Sharing lets `pi --resume` find the sessions and Paseo resume them after account removal.
- For managed accounts, `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` override Pi's `httpProxy`. Set `no_proxy`/`NO_PROXY` to the inherited list minus bypasses for Anthropic or the account base URL, plus `localhost`, `127.0.0.1` and `::1`.
  - Accounts without a proxy inherit the CLI login's proxy if set and their key would not cross it over plain `http://`. Keep the base URL host in the bypass list if already present. Otherwise pass no proxy variables and use the daemon network or Pi's `httpProxy` as usual.
  - A managed proxy overlays `httpProxy` onto a local `settings.json` derived from Pi's. Clearing it restores the symlink. Terminal `pi` launched with that folder uses the proxy unless the environment overrides it.
  - A saved key cannot go to a new destination. Re-enter it to change the base URL. To add a proxy for a remote plain `http://` base URL, remove and re-add the account with both settings and the key. This prevents anyone who sees only the key suffix from redirecting it through a proxy that can read it. An explicitly entered key with a plain `http://` URL and proxy is accepted with the form's warning.
  - Reject a proxy if the CLI login's `models.json` sends another provider's stored or environment API key, available to every account, to a remote plain `http://` endpoint. Also reject clearing a proxy if it exposes the account key over plain `http://` via the inherited CLI proxy. If an inheriting account's folder is moving, retry CLI proxy changes after the move.
- Pi extensions are shared and can redirect Anthropic requests after `models.json` loads (for example `pi.registerProvider("anthropic", { baseUrl })`), sending the account's key to that destination. Install only extensions you trust with your keys.
- Anthropic's `authentication_error` marks the account signed out. Use **Fix key** on the card to replace the key.
- Each account gets `~/.pi-config/pi-<account>.sh`. Add `~/.pi-config` to `PATH` using the line under Pi accounts, then run for example `pi-work.sh`. The script sets `PI_CODING_AGENT_DIR`, reads Paseo's proxy variables and blank `ANTHROPIC_*` key, custom-header and federation variables from the plugin-maintained `zerosub.env` in the account folder, overrides shell exports and runs `pi`. Scripts follow renames. The plugin never overwrites scripts it did not write, so daemons can share the directory.
- Removing a Pi account outside `homes/` leaves its folder, key and script. The script's second line records that Paseo Subscriptions no longer manages it. Restore it via **Add → A folder set up already** with its path. It keeps the key, base URL and proxy and takes the folder name. Accounts still in `homes/` enter cleanup, which deletes the folder and key once no open agent uses it. Pi accounts cannot be disabled because no other Pi account would take over. Change the default or remove the account instead.

## Grok accounts

Grok supports SuperGrok and X Premium+. The section appears when a Paseo provider runs `grok agent stdio` (as the Grok catalog entry does) and the daemon host can run `grok`, or when you add a Grok account. Without the CLI, there is no section or warning. The first card uses Grok's CLI login (`~/.grok` or the daemon's `GROK_HOME`) and Paseo's normal launch behavior.

- **Add** under Grok runs `grok login`. A browser on the host completes sign-in automatically. Elsewhere, select **Use a code instead**, open the page on any device and confirm the code shown.
- **Conversations stay on their starting account.** Use the account button, `/account`, next-agent pick or default for new Grok agents. Existing conversations stay put when the default changes and have no hand-off. Start a new agent to use another account.
- **Weekly usage.** The plugin reads `grok usage --json` in the account home. It accepts weekly reports with status `ok`, usage from 0–100% and a valid reset time. For unknown formats, check `/usage` inside Grok. The card explains timeouts and known CLI errors.
- **No automatic switching, banked resets or cross-provider forks.** The plugin does not monitor Grok turns for limits or sign-outs.
- Archive all Grok conversations on an account before you can remove it.

How it works:

- Grok providers extend `acp` and run `grok` (including a path or `grok-<version>`) with `agent … stdio`. Leave providers as configured if disabled, joining a shared leader (`--leader`), or supplying login or endpoint overrides in `env` (`GROK_HOME`, `GROK_AUTH`, `GROK_AUTH_PATH`, API-key, external-provider or OIDC variables, `GROK_DEPLOYMENT_KEY` or `GROK_CLI_CHAT_PROXY_BASE_URL`).
- Added agents use `$PASEO_HOME/paseo-subscriptions/data/homes/grok-<id>` as `GROK_HOME` and its `auth.json` as `GROK_AUTH_PATH`. Blank known daemon-level login, API-key, external-provider, OIDC, deployment-key and chat-proxy overrides to prevent fallback to another login, key or endpoint.
- The home isolates `auth.json`, MCP `mcp_credentials.json`, fetched account data (`settings_cache.json`, `models_cache.json`, `experiments_remote_opt_out`, team `managed_config.toml` and `requirements.toml`), and process locks, sockets, leader and logs. Linux sandbox policy requires real paths, so the plugin copies `hooks/`, `hooks-paths`, `config.toml`, `trusted_folders.toml`, `sandbox.toml`, `bundled/` and `bundles/` per account. Sync updates changed sources only where the destination still matches the previous copy. Sessions, memory, skills and plugins link to the CLI home.
- Read identity (email, user and team) from the home's `auth.json` without reading the login itself.

Live plan reporting, quota exhaustion and removal after archival remain unverified.

## Cursor accounts

Cursor account management requires Linux. Its section appears when a Paseo provider runs `cursor-agent acp` (as the Cursor catalog entry does) and `cursor-agent` runs on the daemon host, or when you add a Cursor account. The first card uses Cursor's CLI login and Paseo's normal launch behavior.

- **Add** under Cursor runs `cursor-agent login`. Follow the link from any device, including a phone, and sign in without a code.
- **Linux only.** On macOS, Cursor uses the Keychain or `~/.cursor/auth.json`. On Windows, it uses `%APPDATA%`. Isolation would move `HOME` or `APPDATA` for the agent and all its tools, so the plugin reports Cursor unavailable there and Paseo starts agents normally. A Cursor variable that isolates only the login would unblock both.
- **Conversations stay on their starting account**, as with [Grok](#grok-accounts).
- **Usage unavailable in Paseo Subscriptions.** The plugin uses `cursor-agent`, which exposes no plan usage command. Check Paseo’s **Host → Usage** or Cursor’s dashboard.
- **No automatic switching or cross-provider forks.** The plugin does not monitor Cursor turns for limits or sign-outs.
- Archive all Cursor conversations on an account before you can remove it.

How it works:

- Cursor providers extend `acp` and run `cursor-agent`, by name or path, with `acp`. The `agent` alias is excluded. Leave providers as configured if disabled, passing `--api-key` or `--endpoint`, or setting `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN`, `CURSOR_API_ENDPOINT`, `XDG_CONFIG_HOME`, `CURSOR_CONFIG_DIR` or `AGENT_CLI_CREDENTIAL_STORE=memory` in `env`.
- Cursor stores its login in `cursor/auth.json` under `XDG_CONFIG_HOME` (`~/.config`). Added agents, their tools (git, gh, etc.) and Paseo terminals get `$PASEO_HOME/paseo-subscriptions/data/homes/cursor-<id>` as `XDG_CONFIG_HOME`. The home mirrors entries from the original `$XDG_CONFIG_HOME` or `~/.config` via links so tools use their usual settings. Only `cursor/` is private to the account.
- With `XDG_CONFIG_HOME` set, Cursor keeps settings, chats and ACP sessions in the account's `cursor/` rather than `~/.cursor`. It links everything from `~/.cursor` or the daemon's `CURSOR_CONFIG_DIR` except the login, `cli-config.json` (identity, request team and team privacy mode) and `statsig-cache.json` (user-ID-scoped feature flags). Chats, ACP sessions and projects stay shared. New accounts copy `cli-config.json` without identity-related entries, retaining model, permissions and sandbox settings.
- Added accounts set `AGENT_CLI_CREDENTIAL_STORE=file` so the isolated login persists. Blank daemon `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN` for added accounts because either would override and replace the stored login. The CLI login still uses them and the plugin warns. Blank `CURSOR_CONFIG_DIR` for added accounts to preserve their own `cli-config.json`.
- Read identity (email, user and team) from `cursor-agent status --format json` in the account home without reading the login file.

Second-account resume and plan limits remain unverified.

## Antigravity accounts

On Linux, use Paseo's built-in Antigravity provider with `agy` 1.5.1+, or a custom profile (`extends: "acp"`) that runs `agy` by name or path, or `agy-<version>`, with `acp`. Leave profiles as configured if disabled, passing directory or endpoint flags (`--gemini-dir`, `--gemini_dir`, `--app-data-dir`, `--app_data_dir`, `--cli_dir_name`, `--cloud_code_endpoint`, `--use_stubby_auth`) or setting `HOME`, `USERPROFILE` or Antigravity auth variables in `env`. The CLI login uses Paseo's environment. For a separate sign-in, select **Antigravity → Add → Google sign-in**, open Google's sign-in page and paste the returned code.

For a billed Google Cloud service account, see [Vertex AI setup](usage.md#vertex-ai-discovery). For a Gemini-compatible gateway, see [Antigravity gateway accounts](api-accounts.md#antigravity-gateway-accounts).

Added subscription accounts run `agy` with a private home and file-backed sign-in. Agent tools inherit that home. When renewing a known personal account, the plugin verifies the new sign-in in a temporary home before replacing the old one.

Select an account for a new agent or set the default. For an idle conversation, select another account from the Account menu. The plugin copies the conversation with `sqlite3` on the daemon host and reopens the tab on that login. If either step is unsafe, it can continue in a new tab. **Switch at the limit** can switch to an eligible account on a quota error or confirmed sign-out. **Keep going after a switch** resumes work.

Matching personal Google sign-ins pause one entry for new agents. Enterprise sign-ins stay separate because one email can represent several organizations. For an existing pair, set the preferred entry as default. Desktop identity uses Linux Secret Service via `secret-tool` (`libsecret-tools` on Debian and Ubuntu); the sign-in-empty check also calls `gdbus` (`libglib2.0-bin`).

**Soonest reset** uses the requested model group’s weekly reset, then its five-hour reset. If no model is specified, routing checks the catalog default. If the model is unknown or unrecognized, automatic switching skips accounts with every reported group exhausted. A full group without a reset time stays blocked until a new reading shows room. A quota error also blocks sibling models in the same group. A full window blocks the group until the last full window resets. Set limits on quota buckets from `agy /usage`. AI credits from `agy /credits` are for reference.

## Other harnesses and host usage

GitHub Copilot, Oh My Pi (OMP), Muse Code and other agents use their configured logins. OpenCode supports [Claude handoffs](failover.md) and [an optional Vertex profile](usage.md#vertex-ai-discovery). Paseo Subscriptions manages accounts for Claude, ChatGPT (Codex), Pi, Grok, Cursor and Antigravity.

Paseo’s **Host → Usage** shows quota reports from its own sources, including Copilot, Cursor, Grok, Oh My Pi, Muse Code and OpenCode Go. Reports appear when the source can read usage for a login. They are separate from this plugin’s routing limits. [Paseo usage sources](https://paseo.sh/docs/plugins/reference#usage-sources)
