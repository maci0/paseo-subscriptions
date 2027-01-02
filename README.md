# Accounts

Manage Claude, ChatGPT (Codex), Antigravity, Grok and Pi accounts in [Paseo](https://paseo.sh). Check quotas, pick an account for each agent and switch accounts at limits where the provider allows it.

Accounts 3.0.0 adds isolated browser sign-in, local Claude auth import and portable account bundles. See [Moving accounts](docs/migration.md#moving-subscription-accounts-between-hosts).

<img src="images/dashboard.png" alt="Accounts with sample usage and reset times" width="920" height="751" decoding="async">

[Dark mode](images/dashboard-dark.png) · [Phone layout](images/dashboard-compact.png) · [Guides](#guides) · [Report an issue](https://github.com/maci0/paseo-subscriptions/issues) · [Security](SECURITY.md)

## Try Accounts alongside Subscriptions

Run `bash scripts/pack-preview.sh` in the checkout. The last line names a build folder. Install its `package` directory with `paseo plugin install <directory>`. Look for **Accounts (preview)**. The plugin ID is `accounts`. Subscriptions keeps routing agents, handling failover and providing the composer controls.

Use a separate test login. The preview keeps its own registry and profiles under `$PASEO_HOME/accounts-preview/data`. It leaves the v2 registry alone. It does not import host logins or move agents. [Migrate v2 separately](docs/migration.md) when you finish evaluating it.

Expand a card and use **Billing and spending** to open the provider site in that account’s browser on the host. Verify the signed-in user and organization there. Plan changes, payments, invoices and provider spending limits depend on the provider and your role. Local cost estimates and budgets do not cap provider charges.

## Install

Install the plugin once on each host. If you have ZeroSub or any v2 release, [migrate before installing](docs/migration.md) to keep your accounts, settings and sessions, and change integrations to the [`accounts.*`](docs/contracts.md) RPC names. The old names no longer work.

The daemon must run Paseo 0.23.0 or newer, and desktop and mobile apps 0.20.2 or newer. Turn on **Settings → Plugins → Enable plugins**, install the provider's CLI on the daemon host and enable that provider in Paseo.

Some features need other tools on the daemon host:

- Antigravity accounts on Linux need `sqlite3`, and finding the desktop sign-in needs `secret-tool` and `gdbus`. On Debian and Ubuntu, install `sqlite3 libsecret-tools libglib2.0-bin`.
- On macOS, the plugin runs the system's `/bin/ps` to see which processes use an account's folder.
- Bedrock checks use `aws`, which is optional.
- [Vertex AI accounts and discovery](docs/usage.md#vertex-ai-discovery) use `gcloud`.

For the latest version, paste `https://github.com/maci0/paseo-subscriptions` into **Install from source**. To install this release from a terminal on the host, run:

```bash
paseo plugin install git:maci0/paseo-subscriptions --ref v3.0.0
```

## First account

1. Open **Accounts** in the sidebar. Your CLI logins are listed already. Select **Add** under Claude or ChatGPT to sign in to another account from any device.
2. Pick an account in the message box or set a default. Expand a card to set the account's priority and weight, and choose how new agents get an account in **Account settings → Setup → New agents**.
3. Drag an account's quota slider to set its maximum. Agents that reach one move to another account where they can. To stop that, turn off **Switch at the limit** in **Account settings → Limits**.

Paid API fallback is off by default, and its charges can exceed your credits. Switching an account or continuing a chat elsewhere can share the history and tool results with another account or provider. See [Privacy and account removal](docs/privacy.md).

## Guides

| Task | Guide |
| --- | --- |
| Manage accounts | [Sign-in, defaults and CLI scripts](docs/accounts.md) · [Multiple hosts](docs/accounts.md#several-hosts) |
| Route agents | [Priority, weights and resets](docs/routing.md) · [Failover and conversation handoffs](docs/failover.md) |
| Track spend | [Quota windows, resets, renewals and API budgets](docs/usage.md) |
| Add providers | [Pi](docs/providers.md#pi-accounts) · [Grok](docs/providers.md#grok-accounts) · [Antigravity](docs/providers.md#antigravity-accounts) |
| Connect paid APIs | [Anthropic](docs/api-accounts.md#anthropic-api-accounts) · [OpenAI](docs/api-accounts.md#openai-api-key-accounts) · [Azure OpenAI](docs/api-accounts.md#azure-openai-accounts) · [AWS Bedrock](docs/api-accounts.md#aws-bedrock-accounts) |
| Recover data | [Backups, restore and recovery targets](docs/backup-restore.md) · [Migrate from ZeroSub](docs/migration.md) |
| Troubleshoot | [Known limitations](docs/limitations.md) · [Account storage and session routing](docs/architecture.md) · [Uninstall](docs/privacy.md#uninstall) |
| Develop | [Build and test](docs/development.md) · [RPCs and timeline events](docs/contracts.md) |

## Credits

- [Kapybara's ZeroSub](https://github.com/kapybara-org/zerosub) provided the [MIT-licensed](LICENSE) foundation for account management and switching.
- [Subman](https://github.com/maci0/subman) inspired renewal estimates, reset expiry warnings and next actions.
- The Quickshell quota widget and [AI Quota](https://github.com/maci0/quota-widget) inspired compact usage bars and threshold colors.
- [Claude Auth Switch](https://github.com/ywy50/paseo-claude-auth-switch) inspired per-key budgets and configurable billing cycles.
- [Paseo Vertex AI](https://github.com/ywy50/paseo-vertex-ai) inspired model discovery by project and region.
