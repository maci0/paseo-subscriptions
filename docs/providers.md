# Additional providers

[All guides](../README.md#guides)

- [Pi accounts](#pi-accounts)
- [Grok accounts](#grok-accounts)
- [Antigravity accounts](#antigravity-accounts)
- [Muse Code accounts](#muse-code-accounts)
- [Other agents and host usage](#other-agents-and-host-usage)

A provider profile uses its own login when its `env` sets `HOME` or `USERPROFILE`, also when it inherits that setting from the base provider.

## Pi accounts

Install [Pi](https://github.com/earendil-works/pi) on the daemon host to show the Pi section. Its first card is the CLI login from `~/.pi/agent` or the daemon's `PI_CODING_AGENT_DIR`. The plugin creates that directory and its `sessions` subdirectory if sharing needs them, and edits the CLI's files only when you change the key or proxy on the card. If you set a proxy, the plugin sets up agents as described below and checks which IP address Anthropic sees. Otherwise agents use Paseo's usual settings. Terminal scripts and external folders need an added account. Select **Add** under Pi and enter:

- **Anthropic API key**, sent as `x-api-key`.
- **Base URL** (optional): a gateway with Anthropic's API. If it is empty, requests go to `https://api.anthropic.com`, even when Pi's own `models.json` sends Anthropic's requests somewhere else.
- **Proxy** (optional): all of the agent's requests go through it, those to other providers included. Change it with the globe button on the card. The card shows the IP address that Anthropic sees (for example `IP: 203.0.113.7 (US)`), read from `cdn-cgi/trace` through the proxy when you add the account, when the proxy changes and every 30 minutes. For the CLI login, this check runs only with a proxy and without a redirect for Anthropic in `models.json`. It doesn't run for added accounts with a base URL of their own.

Select a Pi account with the account button, with `/account` or as the default. Pi changes an agent's account in place by opening the session file again with the other key. Any Pi account, the CLI login included, may bill each request, so the plugin never moves agents to a Pi account by itself. New Pi agents stay on the default whatever **Account selection** says, and an agent whose key was refused stays until you pick another account. Pi reports no usage, so its accounts have no usage bars, banked resets or automatic switching, and its chats are never forked to another provider.

The key button on the CLI login's card changes the Anthropic key in `auth.json` (`anthropic`, replacing an Anthropic `/login` sign-in) and the base URL in `models.json` (`providers.anthropic.baseUrl`). The globe button sets `httpProxy` in `settings.json`. `pi` in a terminal reads these files too.

- For Paseo agents, the plugin sets `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY`, which take precedence over the daemon's proxy settings. `no_proxy` and `NO_PROXY` get the inherited list without `*` and without entries that bypass the proxy for Anthropic, plus `localhost`, `127.0.0.1` and `::1`.
- If one of the CLI login's credentials would cross the proxy over plain `http://`, the plugin passes no proxy variables, and Pi applies `httpProxy`. The plugin refuses a proxy change that would expose a key or sign-in of Anthropic or another provider at that provider's or model's base URL. It looks for them in `auth.json`, `models.json` (read with comments, as Pi does) and the environment.
- The plugin follows symbolic links and keeps the rest of each file, holding Pi's lock while it writes. It backs up each original to `$PASEO_HOME/paseo-subscriptions/data/backups/` (the last five of each file, readable only by the owner). Files with keys or proxy passwords are readable only by the owner. If you leave the key field empty, the saved key stays, and it can go only to its present base URL.

### How Pi accounts work

**Folder.** An added account has its own `PI_CODING_AGENT_DIR`. The plugin creates it in `$PASEO_HOME/paseo-subscriptions/data/homes/pi-<id>` and moves it to `~/.pi-config/pi-<account>`, beside the terminal script. Set `ZEROSUB_PI_DIR` on the daemon to change that place. The folder button under Pi accounts moves accounts to another folder one at a time.

- A folder moves only if no Pi process uses it as `PI_CODING_AGENT_DIR` (checked with `ps -E` on macOS and `/proc` on Linux), no agent was routed there in the last 30 seconds and the plugin is doing nothing else with it. Sessions and other work don't wait for a move. If one starts during a move, the plugin undoes the move and tries again at a later check.
- After a completed move, new sessions use the new folder. If neither path has the folder, a session opens on Pi's CLI login, so that it can't run on the account without its proxy.
- The plugin records a move before it starts, so the next check can finish or undo it after a restart. If Pi creates the old folder again (through the old script, for example) and that prevents undoing the move, the next check completes the move to the folder with the key and leaves the other one for you to delete.
- Settings, extensions, skills, prompts, sessions and other entries are links to the CLI login's, except `auth.json`, `models.json` and the model catalog cache (`models-store.json`).

**Keys.** The managed key, base URL and proxy are in `zerosub.json`, readable only by the owner. The registry has only a short hash of the key.

- `auth.json` is generated from the managed Anthropic key and the CLI login's API keys for other providers. Subscription sign-ins (`/login`, OAuth) and their models stay with the CLI login, because a refresh in one place would invalidate the copied token in the other. Pi expands `$NAME` and runs keys that start with `!`, so the plugin escapes literal keys (`$` as `$$`, a leading `!` as `$!`).
- Pi prefers a stored key to one from the environment. To keep the daemon's credentials away from the account's endpoint, the plugin still blanks `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_OAUTH_TOKEN`. It blanks `ANTHROPIC_CUSTOM_HEADERS`, because the SDK sends those with every request and an `x-api-key` header there can replace the key. It blanks `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID`, so that Pi can't get a federation token when it finds no key.
- `models.json` is generated from the CLI login's file with the account's Anthropic base URL. The plugin removes other Anthropic keys and headers, and the `baseUrl` and `headers` of single models, so that no model sends the account's key to the CLI login's endpoint.
- Both files are generated again every 30 seconds and before a session opens. Don't edit them, and don't run `/login` in the managed directory.

**Sessions.** Accounts share the CLI login's project sessions (`~/.pi/agent/sessions/--<project path>--`) through `PI_CODING_AGENT_SESSION_DIR`, unless the daemon, the provider's `env` or Pi's settings name a sessions folder already. The provider's `env` takes precedence over the daemon's. Pi's settings are its global file and the project's `.pi/settings.json`. Because of this, `pi --resume` finds the sessions, and Paseo can resume them after the account is removed.

**Proxy.** For an added account, `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` override Pi's `httpProxy`. `no_proxy` and `NO_PROXY` get the inherited list without entries that bypass the proxy for Anthropic or the account's base URL, plus `localhost`, `127.0.0.1` and `::1`.

- An account without a proxy uses the CLI login's, if there is one and the account's key wouldn't cross it over plain `http://`. The host of the base URL stays in the bypass list if it is there already. Otherwise the plugin passes no proxy variables, and the account uses the daemon's network or Pi's `httpProxy` as usual.
- For an account with a proxy, the plugin puts `httpProxy` into a local `settings.json` made from Pi's. Clearing the proxy brings the link back. `pi` started in a terminal with that folder uses the proxy unless the environment overrides it.
- A saved key can't go to a new destination. To change the base URL, enter the key again. To add a proxy for a remote `http://` base URL, remove the account and add it again with both settings and the key. Otherwise someone who sees only the end of the key could redirect it through a proxy that can read it. If you enter a key together with an `http://` URL and a proxy, the form warns you and accepts them.
- The plugin refuses a proxy if the CLI login's `models.json` sends another provider's API key, stored or from the environment, to a remote `http://` endpoint, because every account has that key. It also refuses to clear a proxy if the account's key would then cross the inherited CLI proxy over plain `http://`. If the folder of an account that inherits the CLI login's proxy is being moved, change that proxy again after the move.

**Extensions.** Pi extensions are shared. One can redirect Anthropic's requests after `models.json` has loaded (for example `pi.registerProvider("anthropic", { baseUrl })`) and so send the account's key somewhere else. Install only extensions you trust with your keys.

**Refused keys.** Anthropic's `authentication_error` marks the account signed out. Replace the key with **Fix key** on the card.

**Terminal script.** Each account has a script `~/.pi-config/pi-<account>.sh`. Add `~/.pi-config` to `PATH` with the line shown under Pi accounts, then run `pi-work.sh`, for example. The script sets `PI_CODING_AGENT_DIR`, reads `zerosub.env` from the account's folder and runs `pi`. The plugin keeps `zerosub.env` up to date with Paseo's proxy variables and blank `ANTHROPIC_*` variables for keys, custom headers and federation, which override what your shell exports. The script's name follows the account's. The plugin never overwrites a script it didn't write, so several daemons can use one directory.

**Removal.** Removing a Pi account outside `homes/` leaves its folder, key and script. The second line of the script then says that Paseo Subscriptions no longer manages it. To bring the account back, use **Add → A folder set up already** with its path. It keeps the key, base URL and proxy and gets the folder's name. For an account still in `homes/`, the folder and key move to `data/trash/` for 7 days once no open agent uses them. You can't disable a Pi account, because no other Pi account would take over. Change the default or remove the account instead.

## Grok accounts

Grok works with SuperGrok and X Premium+. The section appears when a Paseo provider runs `grok agent stdio` (as the Grok catalog entry does) and the daemon host can run `grok`, or when you add a Grok account. Without the CLI there is no section and no warning. The first card is Grok's CLI login (`~/.grok` or the daemon's `GROK_HOME`), which Paseo starts as usual.

- **Add** under Grok runs `grok login`. A browser on the host finishes the sign-in by itself. Anywhere else, select **Use a code on another device**, open the page on any device and confirm the code shown.
- A conversation stays on the account it started on. The account button, `/account`, the next-agent pick and the default apply only to new Grok agents. Changing the default moves no existing conversation and hands none off.
- The plugin reads weekly usage with `grok usage --json` in the account home. It accepts a weekly report with status `ok`, a used percentage (over 100% counts as full) and a valid reset time. For other formats, check `/usage` inside Grok. The card explains timeouts and known CLI errors.
- With **Switch at the limit** on, a weekly report of 100% limits the account until its reset, and new Grok agents go to another signed-in account with room. The limit ends early when a later reading is below 90%. Existing conversations stay.
- The plugin doesn't look for limit notices or sign-outs in Grok's turns. It doesn't switch Grok agents at a limit or fork them to another provider, and there are no banked resets.
- Archive all Grok conversations on an account before you remove it.

How it works:

- The plugin manages Grok providers that extend `acp` and run `grok` (also by path, or as `grok-<version>`) with `agent … stdio`. It leaves a provider as configured if that is disabled, joins a shared leader (`--leader`) or has login or endpoint overrides in `env` (`GROK_HOME`, `GROK_AUTH`, `GROK_AUTH_PATH`, a variable for an API key, external provider or OIDC, `GROK_DEPLOYMENT_KEY` or `GROK_CLI_CHAT_PROXY_BASE_URL`).
- Agents on an added account get `$PASEO_HOME/paseo-subscriptions/data/homes/grok-<id>` as `GROK_HOME` and its `auth.json` as `GROK_AUTH_PATH`. The plugin blanks the daemon's known overrides for login, API key, external provider, OIDC, deployment key and chat proxy, so that agents can't fall back to another login, key or endpoint.
- The home keeps its own `auth.json`, MCP sign-ins (`mcp_credentials.json`), account data that Grok fetched (`settings_cache.json`, `models_cache.json`, `experiments_remote_opt_out`, a team's `managed_config.toml` and `requirements.toml`), and process locks, sockets, leader and logs. Grok's sandbox policy on Linux needs real paths, so the plugin copies `hooks/`, `hooks-paths`, `config.toml`, `trusted_folders.toml`, `sandbox.toml`, `bundled/` and `bundles/` for each account. When a source changes, the plugin updates the copy only if you haven't changed it. Sessions, memory, skills and plugins are links to the CLI home.
- The plugin reads the identity (email, user and team) from the home's `auth.json`. The billing check uses the token in it (see [Privacy](privacy.md)).

### Cursor's agent is Grok

Since grok 2.0, `cursor-agent`, `agent` and `grok` are one binary (`--version` reports `[unified]`) with one login in `GROK_HOME`. It ignores `XDG_CONFIG_HOME`, which the plugin used to keep Cursor accounts apart, so Cursor accounts are now Grok accounts.

- A provider that extends `acp` and runs `cursor-agent`, `agent`, `grok` or `grok-<version>` with `acp`, such as Paseo's `cursor` catalog entry, counts as Grok once its binary reports `[unified]`. The plugin runs `--version` on it at most every 10 minutes, with a 5-second timeout. If that fails, the last answer stays, and the plugin tries again after 30 seconds. Until the binary reports `[unified]`, and for a standalone `cursor-agent`, the provider uses its own login.
- The plugin leaves such a provider alone for the same reasons as a Grok one, and also for `--api-key`, `-e` or `--endpoint`, `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN`, `CURSOR_API_ENDPOINT` and `AGENT_CLI_CREDENTIAL_STORE=memory`. For sessions on added accounts it also blanks `CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN` and `CURSOR_CONFIG_DIR`, and `CURSOR_API_ENDPOINT` and `AGENT_CLI_CREDENTIAL_STORE` where they're set.
- The registry converts Cursor accounts once, when it loads. The Cursor CLI login becomes part of Grok's. An added Cursor account whose user and team (or email within the team) match a Grok account becomes part of that one. The Grok account keeps its settings and takes the Cursor account's priority, weight, quota maximums and plan only where it has none. Agents, the default and a next-agent pick move with it.
- Any other Cursor account becomes a signed-out Grok account with a new `grok-<id>` home, and its card asks you to sign in with Grok. The old `cursor-<id>` homes held only the Cursor login. They move to `data/trash/` once no agent uses them. The log names each converted account by ID.
- `cursor-agent acp` is a hidden subcommand of grok 2.0.15. It answers an ACP `initialize` (checked on 2026-12-18), so Paseo's `cursor` provider still starts agents.

Not yet checked with a real account: the reported plan, a used-up quota, and removal after archiving.

## Antigravity accounts

On Linux, use Paseo's built-in Antigravity provider with `agy` 1.5.1 or newer, or a profile of your own (`extends: "acp"`) that runs `agy` (by name or path) or `agy-<version>` with `acp`. The plugin leaves a profile as configured if it is disabled, passes a flag for a directory or endpoint (`--gemini-dir`, `--gemini_dir`, `--app-data-dir`, `--app_data_dir`, `--cli_dir_name`, `--cloud_code_endpoint`, `--use_stubby_auth`) or sets `HOME`, `USERPROFILE` or an Antigravity sign-in variable in `env`. The CLI login uses Paseo's environment. For a separate sign-in, select **Antigravity → Add → Google sign-in**, open Google's sign-in page and paste the code it returns.

For a billed Google Cloud service account, see [Vertex AI setup](usage.md#vertex-ai-discovery). For a gateway compatible with Gemini, see [Antigravity gateway accounts](api-accounts.md#antigravity-gateway-accounts).

Added subscription accounts run `agy` with a private home and keep the sign-in in a file there. The agent's tools get that home too. When you renew a personal account's sign-in, the plugin checks the new one in a temporary home before it replaces the old one.

Select an account for a new agent or set the default. To move an idle conversation, select another account in the Account menu. The plugin copies the conversation with `sqlite3` on the daemon host and reopens the tab on that login. If one of the two steps isn't safe, the conversation can continue in a new tab. **Switch at the limit** can switch to another usable account after a quota error or a confirmed sign-out, and **Keep going after a switch** resumes the work.

When two entries have the same personal Google sign-in, one of them is paused for new agents. Enterprise sign-ins stay separate, because one email address can belong to several organizations. For a pair that exists already, set the entry you prefer as the default. The plugin reads the desktop identity from Linux's Secret Service with `secret-tool` (`libsecret-tools` on Debian and Ubuntu). To check whether a sign-in is there at all, it also calls `gdbus` (`libglib2.0-bin`).

Limits apply to groups of models:

- **Soonest reset** uses the weekly reset of the requested model's group, then its five-hour reset. Without a requested model, it uses the catalog's default. If the model is unknown, automatic switching skips an account only when every group it reports is used up.
- A quota error also blocks the other models of the same group. A group stays blocked until the last of its full windows resets. A full group without a reset time stays blocked until a new reading shows room.
- Set quota maximums on the groups that `agy /usage` shows. The AI credits from `agy /credits` are shown for information.

## Muse Code accounts

Linux only, with `muse` 1.3 or newer and Paseo's built-in `muse` provider enabled (or profiles extending it without `META_API_KEY` or `XDG_CONFIG_HOME`). Added accounts use `$PASEO_HOME/paseo-subscriptions/data/homes/muse-<id>` as `XDG_CONFIG_HOME`, mirroring `~/.config` with only `muse/auth.json` (and its lock) private; sessions, memory and caches stay in `$XDG_DATA_HOME/muse`.

- **Add** runs `muse login` (device page + code, works from any device; open in a private window to keep your Meta browser sign-in separate). Identity and 5-hour/weekly usage come from `muse usage --json` and `auth.json` display fields.
- Conversations stay on the account they started on (no mid-conversation switching or cross-provider hand-off). New agents follow the next-agent pick or the default, skipping accounts at their usage limit when **Switch at the limit** is on.
- Archive blocking Muse Code conversations (or confirm archiving from the remove prompt) before removing an account.

## Other agents and host usage

GitHub Copilot, Oh My Pi (OMP) and other agents use their own logins. OpenCode can take over [a stopped Claude chat](failover.md#when-every-account-of-a-provider-is-out) and use [a Vertex profile](usage.md#vertex-ai-discovery). Paseo Subscriptions manages accounts for Claude, ChatGPT (Codex), Pi, Grok (Cursor's agent included), Antigravity and Muse Code.

Paseo's **Host → Usage** shows quota reports from its own sources, including Copilot, Cursor, Grok, Oh My Pi, Muse Code and OpenCode Go. A report appears when the source can read a login's usage. These reports don't affect this plugin's routing. See [Paseo usage sources](https://paseo.sh/docs/plugins/reference#usage-sources).
