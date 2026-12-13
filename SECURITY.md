# Security policy

This plugin runs inside the Paseo daemon with the daemon user's privileges and handles live provider credentials. See [Threat model](docs/THREAT_MODEL.md) for entry points, trust boundaries and known gaps. The privacy and removal behaviour is in [Privacy and account removal](docs/privacy.md). Model: [Threat model](docs/THREAT_MODEL.md). Privacy/removal behavior: [Privacy and account removal](docs/privacy.md).

## Reporting

Report vulnerabilities through [GitHub issues](https://github.com/maci0/paseo-subscriptions/issues) (the address linked from the README and package metadata), preferably with a minimal reproduction and the affected version. Do not include real credentials, tokens, or `state.json` contents in a report. No dedicated security contact or coordinated-disclosure process is documented in this repository.

Report a suspected vulnerability to the maintainers through a private channel for this repository. Do not open a public issue with exploit details, credentials, or account data. No response-time or release cadence is promised in this file; add one only when assigned.

Include: affected version, entry point (see threat-model inventory), impact, and a minimal reproduction that contains no real tokens, keys, emails, or proxy passwords.

## Supported versions

Only the latest release is supported. The current release is 2.22.0 (`package.json`), requiring Paseo 0.21.1 or newer (`paseo-plugin.json`). Older releases, including the ZeroSub line, receive no security fixes. `bun run release:check` fails when this line, `package.json`, [CHANGELOG.md](CHANGELOG.md), and the `v<version>` tag disagree.

Only the current release line (`2.x`, latest published) receives security fixes. Older installs (`1.x`/ZeroSub) should migrate first ([Migration](docs/migration.md)).

## Security claims

The following held when checked against the code on 2026-12-13. Re-verify before relying on them.

- Own secret files (`azure.json`, `bedrock.json`, Pi account files, the registry and its snapshots) are written owner-readable only (`0600`) inside `0700` directories via atomic write-then-rename. See `docs/privacy.md`, `docs/api-accounts.md`, and `server/storage/json-file.ts`.
- The plugin never performs provider OAuth itself; it delegates sign-in to the provider CLIs. It reads a Claude access token from the CLI store only to call Anthropic usage/reset endpoints and does not log or store provider tokens. See `docs/privacy.md` and `server/providers/claude.ts`.
- Keys are sent only to the endpoint configured for their account. A plain-`http://` base URL is refused where the key would cross an untrusted or inherited proxy. See `docs/api-accounts.md` and `server/service.ts`.
- API keys passed to agent sessions in the process environment can be read by any local process running as the same user. This is inherent to how Paseo launches sessions, not a guarantee this plugin can remove. See `docs/api-accounts.md`.
- This plugin adds no authentication or authorization of its own. Anyone who can call its Paseo RPCs can administer accounts, keys, proxies and imports. Protect the Paseo daemon and client access accordingly. See `docs/THREAT_MODEL.md` (T1).

## Claims, checked against code

- This plugin opens no network listener of its own. The Paseo daemon owns transport and client authentication; plugin RPCs rely on it (see threat model B1).
- Provider sign-ins stay in each CLI's own store/home. The plugin delegates OAuth to the CLIs and never copies provider sign-ins between accounts, except documented home moves and the opt-in MCP sign-in sharing (off by default, off on macOS).
- Registry and home files are written owner-readable only (`0600` files, `0700` folders at creation); typed keys are stored in home credential files, with only hashes/last-4 in the registry/display. Passwords in proxies are masked for display.
- Unmanaged/external folders are preserved on account removal unless the operator explicitly opts into sign-out; managed homes are deleted only after agents idle.

If any claim here stops matching the code, treat the code as ground truth, fix this file first, and record the gap in the threat model.
