/// <reference types="node" />

import { readFileSync } from "node:fs";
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

async function clientBundle(entry = fileURLToPath(new URL("../index.client.tsx", import.meta.url))): Promise<string> {
  const result = await build({
    // Pin the working dir to the repo root: otherwise esbuild's file comments
    // embed whatever absWorkingDir the caller has (the checkout's absolute
    // path when the daemon builds from elsewhere), so the same source
    // bundles differently per build path. The daemon's compiler sets no
    // absWorkingDir; this mirror pinning root at least keeps local measurement
    // path-independent (see the determinism test below).
    absWorkingDir: REPO_ROOT,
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
 * Budget for what every client downloads and parses on load: 414,950 bytes raw / 89,600 gzipped
 * (esbuild cjs, same options as above). Raise only with a measured reason; a failure here means
 * new code reached the bundle without a matching trim. The daemon builds one cjs file with no
 * splitting, so there is no lazy chunk to hide growth in.
 * Latest raise: refresh-failure toasts, filter counts, and save feedback measured 415,722 /
 * 89,301 before trims; deduplication (`caseFirst`, price-row merge, `run`/`act`/`ErrorText`)
 * brought it to 413,701 / 89,5xx. Earlier: 412,500 / 88,650 after no-change-save trims (was
 * 410,500 / 88,283); the 2026 a11y pass was 410,490 / 88,283, 407,285 / 87,663 at 2.22.0, and
 * 395,395 / 84,879 at 2.21.0. Post-2.22.0 and Unicode fixes measured up to 414,906 / 89,251.
 */
const CLIENT_BUDGET_BYTES = 414_950;
const CLIENT_BUDGET_GZIP_BYTES = 89_600;

it("keeps the client bundle within its load budget", async () => {
  const code = await clientBundle();
  expect(Buffer.byteLength(code)).toBeLessThanOrEqual(CLIENT_BUDGET_BYTES);
  expect(gzipSync(code).length).toBeLessThanOrEqual(CLIENT_BUDGET_GZIP_BYTES);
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
