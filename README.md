# Paseo Subscriptions

Manage Claude, ChatGPT (Codex), Antigravity, Grok, Cursor and Pi accounts in [Paseo](https://paseo.sh). Check quotas, pick an account per agent and switch at limits where supported.

<img src="images/dashboard.png" alt="Accounts with sample usage and reset times" width="920" height="670" decoding="async">

[Dark mode](images/dashboard-dark.png) · [Phone layout](images/dashboard-compact.png) · [Guides](#guides) · [Report an issue](https://github.com/maci0/paseo-subscriptions/issues) · [Security](SECURITY.md)

## Install

Install once per host. **Upgrading from ZeroSub or v2.7 and earlier?** [Migrate before installing](docs/migration.md) to preserve accounts, settings and sessions. Update integrations to [`subscriptions.*`](docs/contracts.md). Old RPC names no longer work.

Use Paseo 0.21.1+ on the daemon and 0.20.2+ on desktop and mobile clients. Enable **Settings → Plugins → Enable plugins**. On the daemon host, install the provider CLI. Enable the provider in Paseo. Linux Antigravity accounts also need `sqlite3` on the daemon host, and desktop sign-in lookup needs `secret-tool` and `gdbus` (Debian/Ubuntu: `sqlite3 libsecret-tools libglib2.0-bin`). On macOS, home-process checks spawn `/bin/ps` (stock macOS; no install needed). Install `aws` for optional Bedrock checks and `gcloud` for [Vertex AI accounts and discovery](docs/usage.md#vertex-ai-discovery).

In **Install from source**, paste `https://github.com/maci0/paseo-subscriptions` for the latest commit. To install this release from the host terminal, run

```bash
paseo plugin install git:maci0/paseo-subscriptions --ref v2.26.0
```

## First account

1. Open **Paseo Subscriptions** in the sidebar. Existing CLI logins appear automatically. Select **Add** under Claude or ChatGPT to sign in from any device.
2. Pick an account in the composer or set a default. Expand a card to set priority and weight. Choose a routing strategy in **Account settings → Setup → New agents**.
3. Drag an account’s quota slider to set its limit. Enable **Switch at the limit** in **Account settings → Limits** to move eligible agents.

Paid API fallback is off by default. Charges can exceed credits. Switching or continuing a chat can share history and tool results across accounts or providers. Review [privacy and removal](docs/privacy.md).

## Guides

| Task | Guide |
| --- | --- |
| Manage accounts | [Sign-in, defaults and CLI scripts](docs/accounts.md) · [Multiple hosts](docs/accounts.md#several-hosts) |
| Route agents | [Priority, weights and resets](docs/routing.md) · [Failover and conversation handoffs](docs/failover.md) |
| Track spend | [Quota windows, resets, renewals and API budgets](docs/usage.md) |
| Add providers | [Pi](docs/providers.md#pi-accounts) · [Grok](docs/providers.md#grok-accounts) · [Cursor](docs/providers.md#cursor-accounts) · [Antigravity](docs/providers.md#antigravity-accounts) |
| Connect paid APIs | [Anthropic](docs/api-accounts.md#anthropic-api-accounts) · [OpenAI](docs/api-accounts.md#openai-api-key-accounts) · [Azure OpenAI](docs/api-accounts.md#azure-openai-accounts) · [AWS Bedrock](docs/api-accounts.md#aws-bedrock-accounts) |
| Recover data | [Backups, restore and objectives](docs/backup-restore.md) · [Migrate from ZeroSub](docs/migration.md) |
| Troubleshoot | [Known limitations](docs/limitations.md) · [Account storage and session routing](docs/architecture.md) · [Uninstall](docs/privacy.md#uninstall) |
| Develop | [Build and test](docs/development.md) · [RPCs and timeline events](docs/contracts.md) |

## Credits

- [Kapybara’s ZeroSub](https://github.com/kapybara-org/zerosub) provided the [MIT-licensed](LICENSE) foundation for account management and switching.
- [Subman](https://github.com/maci0/subman) inspired renewal estimates, reset expiry warnings and next actions.
- The Quickshell quota widget and [AI Quota](https://github.com/maci0/quota-widget) inspired compact usage bars and threshold colors.
- [Claude Auth Switch](https://github.com/ywy50/paseo-claude-auth-switch) inspired per-key budgets and configurable billing cycles.
- [Paseo Vertex AI](https://github.com/ywy50/paseo-vertex-ai) inspired model discovery by project and region.
