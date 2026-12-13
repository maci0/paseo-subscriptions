# Agent rules

Paseo plugin managing Claude, Codex, Antigravity, Grok, Cursor and Pi accounts. `CLAUDE.md` is a symlink to this file; keep one copy. Detail lives in `docs/` — link, do not duplicate.

**Commands** (Bun 1.4.5, Node 22 — `.tool-versions`, `package.json`; install with `bun install --frozen-lockfile`):

- `bun run typecheck` — client (`tsconfig.json`) and server (`tsconfig.server.json`) separately
- `bun run test` — `.context` guard first, then Vitest; tests sit beside modules, cross-feature suites in `server/integration/`
- `bun run lint` / `bun run format` — Biome
- `bun run audit:mobile` — no DOM/HTML in `client/` (`bun run test` misses this)
- `bun run guard:context` / `bun run guard:history` — reject `.context/` paths (tracked/staged, or in history since `origin/main`); keep scratch in `.context/` or `.scratch/` (gitignored), never staged
- Load a working copy with `paseo plugin install "$(pwd)"`, then `paseo plugin reload paseo-subscriptions` (needs the `paseo` CLI; absent in headless runs — say so, don't fake it)

Layout: `index.client.tsx` + `client/` (React Native UI), `index.server.ts` + `server/` (`service.ts` coordinates `providers/`, `routing/`, `storage/`, `usage/`, `runtime/`), `shared/` (RPC contracts, view models, preferences, formatting).

## Invariants — break these and the plugin breaks silently

- **Client bundle is Hermes-safe and budgeted.** No classes, no closures capturing a loop's `let`/`const` — the phone's Hermes function-scopes them; `client/bundle.test.ts` enforces both. The daemon builds one cjs file with no splitting, downloaded by every client: keep it within the budget there (395,395 raw / 85,593 gzipped at last measure); raise only with a measured reason. `client/` uses React Native components only — no DOM, HTML tags, `className` or `onClick` (see `audit:mobile`).
- **`shared/` is isomorphic.** It is imported by both bundles: no `node:*`, no React Native, no DOM. New shared types go in `shared/model.ts`; RPCs in `shared/rpc.ts` (`defineRpc`, `subscriptions.*` names — old names are dead).
- **Secrets never widen.** Provider tokens/keys are never logged, stored in the registry, or sent anywhere except the endpoint configured for their account. Plugin-owned secret files (`azure.json`, `bedrock.json`, Pi account files, registry, snapshots) are `0600` in `0700` dirs via atomic write-then-rename (`server/storage/json-file.ts`); the registry keeps only a key hash and last-4, proxy passwords are masked. Sign-in is delegated to each provider CLI — the plugin never does OAuth itself (`docs/THREAT_MODEL.md`, `SECURITY.md`). Test fixtures use fake values only — never real credentials, emails, or `state.json` contents.
- **Never lower a quality gate to pass it.** Don't raise the bundle budget, disable a lint/typecheck rule, delete/skip a test, or weaken an assertion to make a run green; fix the code, or measure and state the reason in the same change.
- **Documentation and comments:** minimize wording; cut filler and repetition; merge overlapping rules without changing scope or precedence. Preserve exact meaning, intent, precision, and every constraint, invariant, requirement, prohibition, exception, verification step, path, command, reference, status and decision. Keep functional code and machine-readable directives verbatim. Never add assumptions, change behavior, weaken requirements, or omit actionable details.
