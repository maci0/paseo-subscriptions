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
 * The phone evaluates what Paseo's daemon builds: the client options of compileTarget(), as of v0.21.1.
 * The daemon then minifies the result, so its bundle is smaller than the one measured here. Resync when
 * that file changes:
 * https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/plugins/compiler-build.ts
 * The daemon runs esbuild 0.25.x; we mirror its options, not its version (both keep class syntax at es2020).
 */
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

async function clientBundle(
  entry = fileURLToPath(new URL("../index.client.tsx", import.meta.url)),
  absWorkingDir: string = REPO_ROOT,
): Promise<string> {
  const result = await build({
    // esbuild's file comments are relative to this. Paseo's compiler leaves it unset, so its bundles
    // name the checkout's path; pinned here, measurements don't depend on where the repo is.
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

/** Built once, outside any test's timeout. */
const bundle = await clientBundle();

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
 * Budget for what every client downloads and parses on load: 450,000 bytes raw / 105,000 gzipped
 * (esbuild cjs, same options as above; gzip from Node's zlib; measured 445,906 / 103,705 after
 * activity feed, pool health + bulk actions, fill_first routing, multi-rule fallbacks, and backups UI).
 * The daemon builds one cjs file with no splitting, so no lazy chunk hides growth. Trim before raising
 * it, and give the measured reason in the commit that does.
 */
const CLIENT_BUDGET_BYTES = 450_000;
const CLIENT_BUDGET_GZIP_BYTES = 105_000;

it("keeps the client bundle within its load budget", () => {
  expect(Buffer.byteLength(bundle)).toBeLessThanOrEqual(CLIENT_BUDGET_BYTES);
  expect(gzipSync(bundle).length).toBeLessThanOrEqual(CLIENT_BUDGET_GZIP_BYTES);
});

// AGENTS.md and docs/development.md quote the budget; keep both copies in step.
it("states the same budget in docs/development.md", () => {
  const dev = readFileSync(fileURLToPath(new URL("../docs/development.md", import.meta.url)), "utf8");
  expect(dev).toContain(
    `${CLIENT_BUDGET_BYTES.toLocaleString("en-US")} bytes raw / ${CLIENT_BUDGET_GZIP_BYTES.toLocaleString("en-US")} gzipped`,
  );
});

it("states the same budget in AGENTS.md", () => {
  const agents = readFileSync(fileURLToPath(new URL("../AGENTS.md", import.meta.url)), "utf8");
  expect(agents).toContain(
    `${CLIENT_BUDGET_BYTES.toLocaleString("en-US")} raw / ${CLIENT_BUDGET_GZIP_BYTES.toLocaleString("en-US")} gzipped`,
  );
});

it("bundles identically regardless of how the entry path is spelled", async () => {
  expect(await clientBundle("./client/../index.client.tsx")).toBe(bundle);
  expect(bundle).not.toContain(REPO_ROOT);
});

// Copies the repo and builds it, past the default 5 s on a slow host; the timeout bounds a hang.
it("bundles byte-identically on a rebuild from a different path and cwd", { timeout: 120_000 }, async () => {
  // node_modules is linked: copying its 389 MB would take most of the test's time.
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
    expect(copied).toBe(bundle);
    expect(copied).not.toContain(copyRoot);
  } finally {
    process.chdir(prevCwd);
    rmSync(copyRoot, { recursive: true, force: true });
  }
});

const source = parse(bundle);

// What a pill's menu reads its agent with went wrong this way on the phone (see `pillMenu`).
it("keeps classes and loop captures out of the Hermes client bundle", () => {
  expect(classLines(source)).toEqual([]);
  // esbuild's helper copies the bundle's exports, only `default`, so its loop runs once.
  const lines = loopCaptures(source, new Set(["__copyProps"])).map(
    (line) => `${line}: ${required(bundle.split("\n")[line - 1]).trim()}`,
  );
  expect(lines).toEqual([]);
});
