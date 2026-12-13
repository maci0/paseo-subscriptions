# Security policy

This plugin runs inside the Paseo daemon with the daemon user's privileges and handles live provider credentials. See [Threat model](docs/THREAT_MODEL.md) for entry points, trust boundaries and known gaps. The privacy and removal behaviour is in [Privacy and account removal](docs/privacy.md).

## Reporting

Report vulnerabilities through [GitHub issues](https://github.com/maci0/paseo-subscriptions/issues) (the address linked from the README and package metadata), preferably with a minimal reproduction and the affected version. Do not include real credentials, tokens, or `state.json` contents in a report. No dedicated security contact or coordinated-disclosure process is documented in this repository.

## Supported versions

Only the latest release is supported. The current release is 2.21.0 (`package.json`), requiring Paseo 0.21.1 or newer (`paseo-plugin.json`). Older releases, including the ZeroSub line, receive no security fixes.

## Security claims

The following held when checked against the code on 2026-12-13. Re-verify before relying on them.

- Own secret files (`azure.json`, `bedrock.json`, Pi account files, the registry and its snapshots) are written owner-readable only (`0600`) inside `0700` directories via atomic write-then-rename. See `docs/privacy.md`, `docs/api-accounts.md`, and `server/storage/json-file.ts`.
- The plugin never performs provider OAuth itself; it delegates sign-in to the provider CLIs. It reads a Claude access token from the CLI store only to call Anthropic usage/reset endpoints and does not log or store provider tokens. See `docs/privacy.md` and `server/providers/claude.ts`.
- Keys are sent only to the endpoint configured for their account. A plain-`http://` base URL is refused where the key would cross an untrusted or inherited proxy. See `docs/api-accounts.md` and `server/service.ts`.
- API keys passed to agent sessions in the process environment can be read by any local process running as the same user. This is inherent to how Paseo launches sessions, not a guarantee this plugin can remove. See `docs/api-accounts.md`.
- This plugin adds no authentication or authorization of its own. Anyone who can call its Paseo RPCs can administer accounts, keys, proxies and imports. Protect the Paseo daemon and client access accordingly. See `docs/THREAT_MODEL.md` (T1).
