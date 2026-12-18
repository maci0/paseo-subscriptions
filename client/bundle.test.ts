/// <reference types="node" />

import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import ts from "typescript";
import { expect, it } from "vitest";
import { required } from "../shared/required.test-support";

/**
 * The phone evaluates what Paseo's daemon builds: the client options of compileTarget() in
 * getpaseo/paseo packages/server/src/server/plugins/compiler.ts (same in v0.9.1 through v0.11.4, except
 * `mainFields`, added after v0.9.1). Resync when that file changes:
 * https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/plugins/compiler.ts
 * The daemon runs esbuild 0.25.x; we mirror its options, not its version (both keep class syntax at es2020).
 */
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

async function clientBundle(
  entry = fileURLToPath(new URL("../index.client.tsx", import.meta.url)),
  absWorkingDir: string = REPO_ROOT,
): Promise<string> {
  const result = await build({
    // Pin the working dir to the repo root: otherwise esbuild's file comments
    // embed whatever absWorkingDir the caller has (the checkout's absolute
    // path when the daemon builds from elsewhere), so the same source
    // bundles differently per build path. The daemon's compiler sets no
    // absWorkingDir; this mirror pinning root at least keeps local measurement
    // path-independent (see the determinism test below).
    absWorkingDir,
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    platform: "neutral",
    target: "es2020",
    mainFields: ["module", "main"],
    supported: { "async-await": false },
    external: [
      "@getpaseo/plugin",
      "@getpaseo/plugin/server",
      "@getpaseo/plugin/server/provider",
      "@getpaseo/plugin/server/usage",
      "@getpaseo/plugin/server/acp",
      "@getpaseo/plugin/client",
      "@getpaseo/plugin/client/ui",
      "@tanstack/react-query",
      "react",
      "react/jsx-runtime",
      "react-native",
      "zod",
    ],
    treeShaking: true,
    logLevel: "silent",
    write: false,
  });
  return required(result.outputFiles[0]).text;
}

function parse(code: string): ts.SourceFile {
  return ts.createSourceFile("client.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

/** Lines with class syntax. Parsing, unlike a regex, ignores comments and strings that say "class". */
function classLines(source: ts.SourceFile): number[] {
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

it("finds class declarations and expressions, not the word", () => {
  expect(classLines(parse('/** class */ const s = "class A {}";\nclass B {}\nconst C = class {};'))).toEqual([2, 3]);
});

/**
 * Lines where a closure uses a `let` or `const` of a loop around it: the loop's own variable or one
 * declared in its body. Each iteration gets its own copy in the spec, but not on Hermes, which
 * scopes them to the function, so every such closure sees the last iteration's value. A closure
 * called before the iteration ends is safe; this can't tell, so none are allowed.
 * Functions named in `ignore` aren't looked into.
 */
function loopCaptures(source: ts.SourceFile, ignore: ReadonlySet<string> = new Set()): number[] {
  const lines = new Set<number>();
  const blockScoped = (list: ts.Node): list is ts.VariableDeclarationList =>
    ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.BlockScoped) !== 0;
  const bind = (name: ts.BindingName, into: Set<string>): void => {
    if (ts.isIdentifier(name)) into.add(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name, into);
  };
  const named = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    return (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      (ts.isMethodDeclaration(parent) && parent.name === node)
    );
  };
  const visit = (node: ts.Node, scoped: ReadonlySet<string>): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ignore.has(node.name.text)) return;
    if (
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      const inner = new Set(scoped);
      const head = "initializer" in node ? node.initializer : undefined;
      if (head && blockScoped(head)) for (const declaration of head.declarations) bind(declaration.name, inner);
      const collect = (child: ts.Node): void => {
        if (ts.isFunctionLike(child)) return;
        if (blockScoped(child)) for (const declaration of child.declarations) bind(declaration.name, inner);
        ts.forEachChild(child, collect);
      };
      collect(node.statement);
      ts.forEachChild(node, (child) => visit(child, inner));
      return;
    }
    if (ts.isFunctionLike(node) && scoped.size > 0) {
      const uses = (child: ts.Node): void => {
        if (ts.isIdentifier(child) && scoped.has(child.text) && !named(child))
          lines.add(source.getLineAndCharacterOfPosition(child.getStart()).line + 1);
        ts.forEachChild(child, uses);
      };
      uses(node);
      ts.forEachChild(node, (child) => visit(child, new Set()));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, scoped));
  };
  visit(source, new Set());
  return [...lines].sort((a, b) => a - b);
}

it("finds closures that use a loop's let or const, and nothing else", () => {
  const code = [
    "for (const a of list) {",
    "  const b = a.x;",
    "  later(() => a + b);",
    "  now(function () { return { a: 1 }.a; });",
    "}",
    "for (var c of list) later(() => c);",
    "function outside() { return a; }",
  ].join("\n");
  expect(loopCaptures(parse(code))).toEqual([3]);
});

/**
 * Budget for what every client downloads and parses on load: 441,200 bytes raw / 96,600 gzipped
 * (esbuild cjs, same options as above). Raise only with a measured reason; a failure here means
 * new code reached the bundle without a matching trim. The daemon builds one cjs file with no
 * splitting, so there is no lazy chunk to hide growth in.
 * Pi and OpenCode model shortcuts for empty host catalogs measured 439,049 raw / 95,322 gzipped.
 * Vertex AI setup, account-scoped discovery and client fixes measured 436,855 raw / 94,693 gzipped.
 * Drag handles, keyboard reordering and host storage measured 425,220 raw / 92,554 gzipped
 * against 418,979 / 90,703 before tile reordering.
 * Prior raise: merging the focus-ring accessibility pass with the shared `MONO` token measured
 * 417,384 raw / 89,610 gzipped (Node zlib, the vitest runtime); the budget rises to that measure
 * with headroom.
 * Prior raise: accessibility pass (visible focus rings on tabs/rows/slider/section headers,
 * radio/menu/slider keyboard handling, toggle pressed state) measured 416,832 raw / 89,413
 * gzipped; the budget rises to that measure with headroom.
 * Prior raise: refresh-failure toasts, filter counts, and save feedback (no-change saves
 * disabled) measured 415,722 raw / 89,301 gzipped before trims; deduplication (`caseFirst`,
 * price-row merge, shared `run`/`act`/`ErrorText` helpers) brought it to 413,701 / 89,5xx, still
 * above the old budget, so the budget rises to the trimmed measure with headroom. Earlier:
 * 412,500 / 88,650 after no-change-save trims (measured 412,343 / 88,573 after no-change-save
 * disabling in account forms plus trims: deduped Retry buttons, unified price-row parsing,
 * shorter hints; was 410,500 / 88,283); the 2026 a11y pass was 410,490 / 88,283 (menu
 * `menu`/`menuitem` roles + Escape, per-account card-action names, `pressed` toggle state,
 * Bedrock `radiogroup` arrows, native `accessibilityValue` on bars), 407,285 / 87,663 at
 * 2.22.0, and 395,395 / 84,879 at 2.21.0.
 * Raised for WCAG disclosure states (`expanded` on toolbar/details/menu toggles), `alert` roles
 * on form/connection errors so screen readers announce them, and minimum touch targets; also
 * covers post-2.22.0 fixes (proxy-password masking in client errors, NFC-fold search, named-zone
 * plan validation, local reset day) measured @ `259b28c` plus dead-code trims at 408,152 / 88,018.
 * Post-2.22.0 correctness fixes measured 408,456 raw / 88,071 gzipped (+1,171 / +408 from
 * 2.22.0): billing-zone validation in `shared/planning.ts` (`namedZone` superRefine, rejects
 * fixed offsets), NFC folding in composer search (`matching` via `fold`) and reset-day locale
 * formatting, the shared `hasControlCharacter` guard pulled in by `shared/rpc.ts`, grapheme
 * `containing()` fast paths in `shared/text.ts` truncation, `capitalize` NFC, and
 * proxy-password masking in `client/store.ts`.
 * Non-finite guards on money/percent formatting (raised to 85,705 gzipped; NaN/Infinity from
 * unvalidated provider data must not render as a number) and the 2.22.0 quota-palette/type
 * tokens raised it before; combined with the 2.22.0 increase to 406,615 / 87,396, the union
 * measured 407,285 raw / 87,663 gzipped.
 * Subsequent Unicode fixes measured 414,906 raw / 89,251 gzipped: `fold` strips a run of
 * leading BOM/ZWSP, `keyHint` falls back for a final grapheme over four units, price-row
 * model keys are NFC and refuse `__proto__` in `fromPriceRows`.
 * Unicode fixes measured 414,822 raw / 89,177 gzipped: `hasControlCharacter` in shared/text.ts
 * now also refuses invisible format characters (bidi controls, zero-width space, BOM) in
 * labels, `fold` drops a leading BOM/ZWSP, price keys are NFC in shared/rpc.ts + cleanPrices,
 * and estimateApiCost NFC-normalizes model names. (HEAD already measured 414,599 / 89,079,
 * over the old budget; this raise covers that drift plus this delta, with headroom.)
 * Strict RPC inputs measured 417,679 raw: every `subscriptions.*` input in shared/rpc.ts,
 * shared/planning.ts and server/rpc-move.ts is now `z.strictObject`, so a request carrying
 * undeclared fields (kind, home, signedIn, …) is refused instead of silently stripped.
 * Gzip from the numerics pass (`formatUsd`/`formatMoney` cent-exact USD formatting at any
 * magnitude plus saturating token sums) measured 89,652 gzipped on its own branch; merged
 * with the strict-RPC raise above, the union measured 418,202 raw / 89,931 gzipped, so the
 * raw budget rises to that measure with headroom (gzip stays at the HEAD raise's 89,900 —
 * the union's gzip sits just under it).
 * Union of the 2026 a11y pass (Bedrock radio arrow focus, form-error live regions, single
 * announcement for the insecure-base-URL warning, native toggle state; measured 418,8xx raw /
 * 89,915 gzipped on its branch) with zoned Fast deadlines (measured 420,220 raw / 90,590
 * gzipped: the client now reads a Fast date's deadline in its picked zone (`codexFastLive`)
 * instead of UTC midnight, so a client east of UTC no longer shows Fast live past its picked
 * day; the midnight-gap fix rides along) measured 420,379 raw / 90,786 gzipped; the budget
 * rises to that measure with headroom.
 * Upstream ports measured 439,609 raw / 95,570 gzipped at 2026-12-18: the Remove dialog lists
 * the conversations blocking removal, and Antigravity gains a gateway API key form. Each fit
 * the old budget on its own branch; together they don't.
 * Usage, reset and renewal alerts (an Alerts settings section plus a per-account select) and the
 * burn-rate forecast, with the shared Azure/Bedrock price editor trimming 1,765 raw, measured
 * 440,634 raw / 96,366 gzipped at 2026-12-18.
 * Read renewals (Claude estimate, ChatGPT and Grok plan change and price note) measured 441,044 raw
 * / 96,466 gzipped.
 * Merging Cursor into Grok (reading saved `cursor` timeline rows and tile order as `grok`, net of the
 * removed Cursor sign-in step) measured 441,193 raw / 96,543 gzipped.
 */
const CLIENT_BUDGET_BYTES = 441_200;
const CLIENT_BUDGET_GZIP_BYTES = 96_600;

it("keeps the client bundle within its load budget", async () => {
  const code = await clientBundle();
  expect(Buffer.byteLength(code)).toBeLessThanOrEqual(CLIENT_BUDGET_BYTES);
  expect(gzipSync(code).length).toBeLessThanOrEqual(CLIENT_BUDGET_GZIP_BYTES);
});

// AGENTS.md and docs/development.md quote the budget; pin both copies too
// (development.md drifted to the previous 418,500 / 89,900 while the
// enforced constants rose, with no test noticing).
it("states the same budget in docs/development.md", () => {
  const dev = readFileSync(fileURLToPath(new URL("../docs/development.md", import.meta.url)), "utf8");
  expect(dev).toContain(
    `${CLIENT_BUDGET_BYTES.toLocaleString("en-US")} bytes raw / ${CLIENT_BUDGET_GZIP_BYTES.toLocaleString("en-US")} gzipped`,
  );
});

// AGENTS.md quotes the budget to every agent session; pin its copy too.
it("states the same budget in AGENTS.md", () => {
  const agents = readFileSync(fileURLToPath(new URL("../AGENTS.md", import.meta.url)), "utf8");
  expect(agents).toContain(
    `${CLIENT_BUDGET_BYTES.toLocaleString("en-US")} raw / ${CLIENT_BUDGET_GZIP_BYTES.toLocaleString("en-US")} gzipped`,
  );
});

it("bundles identically regardless of how the entry path is spelled", async () => {
  // Absolute entry + pinned absWorkingDir must yield the same bytes as the
  // relative default: esbuild relativizes `// <file>` comments against
  // absWorkingDir, so an unpinned build leaks the checkout's absolute path
  // (verified: default vs `/tmp`-rooted builds differed by the prefix, ~3.2 KB).
  const absEntry = fileURLToPath(new URL("../index.client.tsx", import.meta.url));
  expect(await clientBundle(absEntry)).toBe(await clientBundle());
  expect(await clientBundle()).not.toContain(REPO_ROOT);
});

// Copies the whole checkout (node_modules included), then builds twice — well past
// the default 5 s on a slow host; the timeout bounds a hang, not the work.
it("bundles byte-identically on a rebuild from a different path and cwd", { timeout: 30_000 }, async () => {
  // Reproducibility proof (the double-build check): the same source built
  // from a copied checkout at a different absolute path, with a different
  // process cwd, must produce identical bytes. Without the pinned
  // absWorkingDir in clientBundle() the file comments relativize against
  // the caller cwd/checkout and this fails: 50 comment lines differ
  // (~600 B) for longer vs shorter tmp paths, and the daemon unpinned
  // compiler has the same leak (documented in the clientBundle comment).
  // node_modules is symlinked, not copied: it is 389 MB, and copying it
  // pushed this test past vitest's 5s default timeout on slower machines
  // (measured 2.2s for the copy alone here, 5.2s+ end to end). A symlinked
  // tree resolves identically for esbuild — only the checkout path and cwd
  // vary, which is what this check proves. Expiry: none; if esbuild starts
  // embedding resolved symlink targets, the byte-identity assertion fails
  // loudly and the copy can return with an explicit timeout.
  const copyRoot = mkdtempSync(join(tmpdir(), "repro-bundle-"));
  const prevCwd = process.cwd();
  try {
    cpSync(REPO_ROOT, copyRoot, {
      recursive: true,
      filter: (src) =>
        !src.startsWith(join(REPO_ROOT, ".git")) &&
        !src.includes("/.scratch") &&
        src !== join(REPO_ROOT, "node_modules") &&
        !src.startsWith(`${join(REPO_ROOT, "node_modules")}/`),
    });
    symlinkSync(join(REPO_ROOT, "node_modules"), join(copyRoot, "node_modules"), "dir");
    process.chdir(copyRoot);
    const copied = await clientBundle(join(copyRoot, "index.client.tsx"), copyRoot);
    process.chdir(prevCwd);
    expect(copied).toBe(await clientBundle());
    expect(copied).not.toContain(copyRoot);
  } finally {
    process.chdir(prevCwd);
    rmSync(copyRoot, { recursive: true, force: true });
  }
});

// What a pill's menu reads its agent with went wrong this way on the phone (see `pillMenu`).
it("keeps classes and loop captures out of the Hermes client bundle", async () => {
  const code = await clientBundle();
  const source = parse(code);
  expect(classLines(source)).toEqual([]);
  // esbuild's helper copies the bundle's exports, only `default`, so its loop runs once.
  const lines = loopCaptures(source, new Set(["__copyProps"])).map(
    (line) => `${line}: ${required(code.split("\n")[line - 1]).trim()}`,
  );
  expect(lines).toEqual([]);
});
