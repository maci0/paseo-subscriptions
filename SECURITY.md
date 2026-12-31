# Security policy

The plugin runs inside the Paseo daemon with the daemon user's privileges and handles live credentials. The [threat model](docs/THREAT_MODEL.md) lists entry points, trust boundaries and known gaps. [Privacy and account removal](docs/privacy.md) describes how data is handled.

## Reporting

Report vulnerabilities privately for this repository. Never open a public issue with exploit details, credentials or account data. There is no dedicated security contact and no promised response time.

Include the affected version, the entry point, the impact and a minimal reproduction. Leave out real credentials, tokens, emails, proxy passwords and the contents of `state.json`.

## Supported versions

Only the latest release receives security fixes. The current release is 2.31.1 (`package.json`) and needs Paseo 0.21.1 or newer (`paseo-plugin.json`). `bun run release:check` fails when this line, `package.json`, [CHANGELOG.md](CHANGELOG.md) and the `v<version>` tag disagree. ZeroSub and 1.x installs should [migrate first](docs/migration.md).

## Security claims

If a claim stops matching the code, the code is right: fix this file and record the gap in the [threat model](docs/THREAT_MODEL.md).

- **Access.** The plugin opens no network listener and adds no authentication of its own. Anyone who can call the daemon's `subscriptions.*` RPCs can administer accounts, keys, proxies and imports, so protect access to the daemon. RPC inputs refuse undeclared fields.
- **Secrets at rest.** The plugin writes its own files (`azure.json`, `bedrock.json`, `gateway.json`, Pi account files, registry, snapshots) with mode `0600` by atomic rename, in directories it creates with mode `0700`. Experimental isolated browser profiles live under `data/browser-profiles/<sanitized-account-id>` with mode `0700`, reject path traversal and symlinks, and are deleted on account removal or profile reset. It doesn't tighten directories that exist already (except plugin-owned browser profile directories). The registry stores a truncated SHA-256 digest of each API key, and the app receives only the key's last four characters.
- **Secrets in use.** A key goes only to its account's configured endpoint. The plugin's own requests use HTTPS and refuse redirects. The one exception is the Bedrock form's region lookup at the EC2 metadata address (`http://169.254.169.254`), which sends no account secret. The plugin refuses an `http://` base URL where the key would cross an untrusted or inherited proxy. Agent processes receive keys in their environment, which other processes of the same user can read.
- **Sign-in.** The provider's CLI signs in. The plugin does no OAuth and never copies a provider sign-in between accounts, except when [moving a home](docs/accounts.md) and with opt-in [MCP sign-in sharing](docs/accounts.md#share-mcp-sign-ins-between-claude-accounts-optional). It reads access tokens for usage, reset and billing requests to that provider only, and never logs or stores them.
- **Logs and errors.** The plugin strips emails, home user names, values that look like credentials, browser cookie headers/session values and proxy passwords before text reaches the logs or the app. A changed key or proxy is logged only as its last four characters or as a masked proxy.
- **Account isolation.** Added accounts blank the environment variables that would override their sign-in, except a Codex workload identity ([limitation](docs/limitations.md#usage-sessions-and-sign-in)). Folders shared with the CLI home ([How it works](docs/architecture.md#account-homes)) are not isolated.
- **Removal and recovery.** Removed homes move to `data/trash/` for 7 days, and a failed move stops the removal. External folders keep their sign-in unless you choose to sign them out. Snapshots and kept copies restore damaged files. `bun run restore:drill` checks this on a temporary copy, which contains secrets if you keep it with `--keep`.
- **Supply chain.** Install tagged releases: `paseo plugin install git:maci0/paseo-subscriptions --ref v2.31.1`. The package is unsigned. Dependencies are pinned exactly with sha512 integrity, only `esbuild` runs an install script, and CI fails on any `bun audit` advisory.
