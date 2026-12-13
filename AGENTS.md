# Agent rules

Paseo plugin managing Claude, Codex, Antigravity, Grok, Cursor and Pi accounts. `CLAUDE.md` is a symlink to this file; keep one copy. Detail lives in `docs/` — link, do not duplicate.

**Commands** (Bun 1.4.5, Node 22.20.8 — pins in `.bun-version`/`.nvmrc`, mirrored in `.tool-versions`; install with `bun install --frozen-lockfile`):

- `bun run typecheck` — client (`tsconfig.json`), server (`tsconfig.server.json`) and scripts (`tsconfig.scripts.json`) separately
- `bun run test` — `.context` guard + install preflight first, then Vitest; single file: `bun run test:one -- <path>` (skips guards). Tests sit beside modules, cross-feature suites in `server/integration/`
- `bun run verify` — toolchain guard + guards + preflight + lint + format:check + typecheck + audit:mobile + tests + SBOM generation; run before PR (CI adds only the online `bun audit` advisory gate)
- `bun run lint` / `bun run format` (writes) / `bun run format:check` (verifies) — Biome
- `bun run audit:mobile` — no DOM/HTML in `client/` (`bun run test` misses this)
- `bun run guard:context` / `bun run guard:history` — reject `.context/` paths (tracked/staged, or in history since `origin/main`); keep scratch in `.context/` or `.scratch/` (gitignored), never staged
- Load a working copy with `paseo plugin install "$(pwd)"`, then `paseo plugin reload paseo-subscriptions` (needs the `paseo` CLI; absent in headless runs — say so, don't fake it)
- Never run `bunx`/`npx` for build/test tools (fetches unpinned code from the network) or hand-edit `bun.lock` — use locked binaries via `bun run`; a `--frozen-lockfile` mismatch means your Bun differs from `.bun-version`, so fix the version, not the lockfile

Layout: `index.client.tsx` + `client/` (React Native UI), `index.server.ts` + `server/` (`service.ts` coordinates `providers/`, `routing/`, `storage/`, `usage/`, `runtime/`; test support in `server/testing/`), `shared/` (RPC contracts, view models, preferences, formatting), `scripts/` (guards, `migrate.ts`, `release-check.mjs`, `sbom.mjs`).

## Invariants — break these and the plugin breaks silently

- **Client bundle is Hermes-safe and budgeted.** No classes, no closures capturing a loop's `let`/`const` — the phone's Hermes function-scopes them; `client/bundle.test.ts` enforces both. The daemon builds one cjs file with no splitting, downloaded by every client: keep it within the budget there (420,500 raw / 90,900 gzipped at last measure); raise only with a measured reason. `client/` uses React Native components only — no DOM, HTML tags, `className` or `onClick` (see `audit:mobile`).
- **`shared/` is isomorphic.** It is imported by both bundles: no `node:*`, no React Native, no DOM. New client-facing shared types go in `shared/model.ts`; RPCs via `defineRpc` (`subscriptions.*` names) in `shared/rpc.ts` and `shared/planning.ts` — server-only contracts in `server/rpc-move.ts`, so their schemas stay out of the client bundle.
- **Secrets never widen.** Provider tokens/keys are never logged, stored in the registry, or sent anywhere except the endpoint configured for their account. Plugin-owned secret files (`azure.json`, `bedrock.json`, Pi account files, registry, snapshots) are `0600` in `0700` dirs via atomic write-then-rename (`server/storage/json-file.ts`); the registry keeps only a truncated SHA-256 key digest (`server/service.ts` `keyDigest`), last-4 `keyHint`s are display-only, and proxy passwords are masked in display/errors (masked values refused on save). Sign-in is delegated to each provider CLI — the plugin never does OAuth itself (`docs/THREAT_MODEL.md`, `SECURITY.md`). Test fixtures use fake values only — never real credentials, emails, or `state.json` contents.
- **Never lower a quality gate to pass it.** Don't raise the bundle budget, disable a lint/typecheck rule, delete/skip a test, or weaken an assertion to make a run green; fix the code, or measure and state the reason in the same change.
- **Documentation and comments:** minimal wording; cut filler/repetition, merge overlaps without changing scope. Preserve meaning, constraints, exceptions, paths/commands and verification steps; keep code and machine-readable directives verbatim. Never add assumptions or weaken requirements.
