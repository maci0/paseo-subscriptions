# Security policy

This plugin runs inside the Paseo daemon with the daemon user's privileges and handles live provider credentials. See [Threat model](docs/THREAT_MODEL.md) for entry points, trust boundaries and known gaps. Privacy and removal behaviour: [Privacy and account removal](docs/privacy.md).

## Reporting

Report a suspected vulnerability through a private channel for this repository. Do not open a public issue with exploit details, credentials, or account data. No dedicated security contact, coordinated-disclosure process, response-time or release cadence is documented in this repository; add one only when assigned by the maintainers.

Include: affected version, entry point (see threat-model inventory), impact, and a minimal reproduction containing no real tokens, keys, emails, or proxy passwords. Do not include real credentials, tokens, or `state.json` contents in a report.

## Supported versions

Only the latest release is supported. The current release is 2.22.0 (`package.json`), requiring Paseo 0.21.1 or newer (`paseo-plugin.json`). Older releases, including the ZeroSub line, receive no security fixes. `bun run release:check` fails when this line, `package.json`, [CHANGELOG.md](CHANGELOG.md), and the `v<version>` tag disagree.

Only the current release line (`2.x`, latest published) receives security fixes. Older installs (`1.x`/ZeroSub) should [migrate first](docs/migration.md).

## Security claims

The following held when checked against the code on 2026-12-13 at `477742b` (release 2.22.0). Re-verify before relying on them.

- This plugin opens no network listener of its own. The Paseo daemon owns transport and client authentication; plugin RPCs rely on it (`docs/THREAT_MODEL.md` T1). This plugin adds no authentication or authorization of its own: anyone who can call its Paseo RPCs can administer accounts, keys, proxies and imports. Protect the Paseo daemon and client access accordingly.
- Own secret files (`azure.json`, `bedrock.json`, Pi account files, the registry and its snapshots) are written owner-readable only (`0600`) inside `0700` directories via atomic write-then-rename (`server/storage/json-file.ts`). See `docs/privacy.md`, `docs/api-accounts.md`. Pre-existing directories are not tightened; `state.json.bad-<time>` copies are `0600`, outside snapshot tiers, newest 5 kept (threat model T12).
- Typed keys are stored in home credential files, with only a truncated SHA-256 digest in the registry and last-4 hints to the app (`server/service.ts` `keyDigest`; `server/providers/azure.ts`, `bedrock.ts`, `pi.ts`, `codex.ts` via `shared/text.ts` `keyHint`). Passwords in proxies are masked for display and a masked value is refused on save; passwords in error text are masked before log/UI (`server/runtime/proxy.ts`, `maskProxyInText`), and credential-shaped values plus account emails/home usernames are redacted from error text before log/UI (`server/runtime/redact.ts` `describeError`/`redactSecrets`, via `server/service.ts` `describe`). Service daemon log lines are redacted whole (`logLine` in `server/service.ts`, `6545717` — labels can be a full email, so the line is scrubbed, not only error text); a few raw lines remain (`index.server.ts` routing failure logs `agentId` only, error via `describe`; `reportStrayHomes` logs stray home names/paths) — see threat model T11. Provider fetches are HTTPS-only through the account proxy where set, response bodies are capped at 1 MiB (oversized/unread bodies cancelled at once, `cappedFetch` in `server/runtime/proxy.ts`, `e11629c`), and with no caller deadline the whole request (tunnel, handshake, response) is bounded at 30 s (`server/runtime/proxy.ts` `proxiedFetch`).
- The plugin never performs provider OAuth itself; it delegates sign-in to the provider CLIs and never copies provider sign-ins between accounts, except documented home moves and the opt-in MCP sign-in sharing (off by default, off on macOS) (`docs/privacy.md`, `server/providers/claude.ts`). It reads a Claude access token from the CLI/Keychain store only for Anthropic usage/profile/reset requests and does not log or store provider tokens (refresh token read only in memory on import, to detect folder sharing CLI login). Provider sign-in URLs parsed from CLI output are host-allowlisted on the parsed URL for Claude, Codex, Grok, Cursor and Antigravity (`server/runtime/run-command.ts` `urlFromOutput`/`allowedUrl`; `server/providers/cursor.ts` `CURSOR_LOGIN_HOSTS`, `server/providers/antigravity.ts` `accounts.google.com`).
- Keys are sent only to the endpoint configured for their account. A plain-`http://` base URL is refused where the key would cross an untrusted or inherited proxy (`server/service.ts`, `server/providers/pi.ts`). See `docs/api-accounts.md`.
- API keys passed to agent sessions in the process environment can be read by any local process running as the same user. This is inherent to how Paseo launches sessions, not a guarantee this plugin can remove. See `docs/api-accounts.md`.
- Unmanaged/external folders are preserved on account removal unless the operator explicitly opts into sign-out; managed homes are moved to `data/trash/` for 7 days before deletion, and deleted only after agents idle (`server/storage/homes.ts` `trashHome`/`removeHome`). Registry, API-usage ledger and usage readings keep tiered snapshots (last 5 writes / 12 h / 7 d, ≤24 per store) in `backups/` (`server/storage/json-file.ts` `snapshotsToKeep`); the file replaced by an edit is first copied aside (newest 5, `0600`), and a failed copy is logged by filename only (`keepPreviousCopyLogged`) — still daemon log only, no separate audit store (threat model T11/T12).

If any claim here stops matching the code, treat the code as ground truth, fix this file first, and record the gap in the threat model.
