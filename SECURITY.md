# Security policy

This plugin runs inside the Paseo daemon with the daemon user's privileges and handles live provider credentials. See the [threat model](docs/THREAT_MODEL.md) for entry points, trust boundaries and known gaps, and [Privacy and removal](docs/privacy.md) for data handling.

## Reporting

Report a suspected vulnerability through a private channel for this repository. Do not open a public issue with exploit details, credentials, or account data. This repository names no dedicated security contact and commits to no response time.

Include the affected version, the entry point, the impact and a minimal reproduction. Leave out real credentials, tokens, emails, proxy passwords and `state.json` contents.

## Supported versions

Only the latest release receives security fixes. The current release is 2.27.0 (`package.json`), requiring Paseo 0.21.1 or newer (`paseo-plugin.json`). `bun run release:check` fails when this line, `package.json`, [CHANGELOG.md](CHANGELOG.md) and the `v<version>` tag disagree. ZeroSub and 1.x installs should [migrate first](docs/migration.md).

## Security claims

If a claim stops matching the code, the code is right: fix this file and record the gap in the [threat model](docs/THREAT_MODEL.md).

- **Access.** The plugin opens no network listener and adds no authentication of its own. Anyone who can call the daemon's `subscriptions.*` RPCs can administer accounts, keys, proxies and imports, so protect access to the daemon. RPC inputs with undeclared fields are refused.
- **Secrets at rest.** Files the plugin owns (`azure.json`, `bedrock.json`, `gateway.json`, Pi account files, the registry and its snapshots) are written `0600` by atomic rename, in directories created `0700`. Existing directories are not tightened. The registry stores a truncated SHA-256 digest of each API key, and the app receives its last four characters.
- **Secrets in use.** Keys go only to the endpoint configured for their account. Plugin requests are HTTPS-only and refuse redirects. An `http://` base URL is refused where the key would cross an untrusted or inherited proxy. Agent processes receive keys in their environment, where any process of the same user can read them.
- **Sign-in.** Provider CLIs perform sign-in. The plugin does no OAuth and does not copy provider sign-ins between accounts, apart from [moving a home](docs/accounts.md) and the opt-in [MCP sign-in sharing](docs/accounts.md#share-mcp-sign-ins-between-claude-accounts-optional). It reads access tokens for usage, reset and billing requests to that provider and does not log or store them.
- **Logs and errors.** Emails, home user names, credential-shaped values and proxy passwords are removed before a message reaches the log or the app. Key and proxy changes are logged with a last-4 hint or a masked proxy.
- **Account isolation.** Added accounts blank environment variables that would override their sign-in. Folders shared with the CLI home, listed in [How it works](docs/architecture.md#account-homes), are not isolated.
- **Removal and recovery.** Removed homes move to `data/trash/` for 7 days, and a failed move stops the removal. External folders stay unless you choose to sign out. Snapshots and kept copies restore damaged files. `bun run restore:drill` proves that on a temporary copy, which contains secrets if kept with `--keep`.
- **Supply chain.** Install the tagged release: `paseo plugin install git:maci0/paseo-subscriptions --ref v2.27.0`. The package is unsigned. Dependencies are pinned exactly with sha512 integrity, only `esbuild` may run an install script, and CI fails on any `bun audit` advisory.
