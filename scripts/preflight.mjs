#!/usr/bin/env bun
// Fails in under a second, naming the fix, when node_modules is absent,
// bun.lock is stale against package.json, or the installed tree no longer
// matches the lockfile. Without it those surface minutes into `bun run test`
// as SBOM failures that read like missing licenses. Read-only: never installs,
// never writes. Part of `bun run test` and `bun run verify`.

import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { answerInfoFlag, argumentProblem, cliArgs, reason, usageError } from "./cli.mjs";

/**
 * CLI declaration (clispec): exit 0 pass, 1 preflight failure (missing or
 * stale install), 2 usage error. Silent on success; diagnostics to stderr.
 * Effects: read_only.
 */
const USAGE = `Usage: bun scripts/preflight.mjs [--help | --version]
       bun run preflight

Fail fast when node_modules is missing or stale against bun.lock /
package.json. Silent on success. Part of \`bun run test\` and \`bun run verify\`.

Options:
  --help, -h   Print this help to stdout and exit 0
  --version    Print the preflight script version to stdout and exit 0

Exit codes: 0 pass, 1 missing/stale install, 2 usage error. Effects: read_only.`;

const args = cliArgs();
answerInfoFlag("preflight", USAGE, args);
if (args.length > 0) usageError("preflight", USAGE, argumentProblem(args, 0));

const FIX =
  "Run `bun install --frozen-lockfile` first (fix the Bun/Node version per .bun-version/.nvmrc if it fails with a lockfile mismatch; never edit bun.lock by hand).";

/** @param {string} rel @returns {string} */
const readText = (rel) => {
  try {
    return readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  } catch (error) {
    console.error(`preflight: could not read '${rel}': ${reason(error)} (run from a full checkout)`);
    process.exit(1);
  }
};
/** @param {string} rel @returns {unknown} */
const readJson = (rel) => {
  try {
    return JSON.parse(readText(rel));
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`preflight: could not parse '${rel}': ${reason(error)}`);
      process.exit(1);
    }
    throw error;
  }
};

if (!existsSync(new URL("../node_modules", import.meta.url))) {
  console.error(`preflight: node_modules missing. ${FIX}`);
  process.exit(1);
}

// bun.lock is JSONC: tolerate trailing commas (same as sbom.mjs).
const lockText = readText("bun.lock").replace(/,\s*([}\]])/g, "$1");
/** @typedef {Partial<Record<"dependencies" | "devDependencies" | "optionalDependencies", Record<string, string>>>} DependencyGroups */
/** @typedef {{ overrides?: Record<string, string> }} Overrides */
/** @type {Overrides & { packages?: Record<string, unknown>, workspaces?: Record<string, DependencyGroups> }} */
let lock;
try {
  lock = JSON.parse(lockText);
} catch (error) {
  console.error(`preflight: could not parse 'bun.lock': ${reason(error)}`);
  process.exit(1);
}
const pkg = /** @type {DependencyGroups & Overrides} */ (readJson("package.json"));

const direct = { ...pkg.dependencies, ...pkg.devDependencies };
const pinned = Object.entries({ ...direct, ...pkg.optionalDependencies });
// Bun lockfile v3 stores version-specific overrides as { ".": version }.
/** @type {Record<string, string | { ".": string }>} */
const overrides = {};
for (const [selector, version] of Object.entries(pkg.overrides ?? {})) {
  const split = selector.lastIndexOf("@");
  overrides[selector] = split > 0 ? { ".": version } : version;
  pinned.push([split > 0 ? selector.slice(0, split) : selector, version]);
}
const lockIdents = new Set();
for (const entry of Object.values(lock.packages ?? {})) {
  if (Array.isArray(entry) && typeof entry[0] === "string") lockIdents.add(entry[0]);
}
for (const [name, version] of pinned) {
  if (!lockIdents.has(`${name}@${version}`)) {
    console.error(
      `preflight: ${name}@${version} pinned in package.json but missing from bun.lock (stale lockfile). ${FIX}`,
    );
    process.exit(1);
  }
}

// A matching nested entry doesn't prove the root workspace was updated.
const lockedRoot = lock.workspaces?.[""];
for (const group of /** @type {const} */ (["dependencies", "devDependencies", "optionalDependencies", "overrides"])) {
  const locked = group === "overrides" ? lock.overrides : lockedRoot?.[group];
  const expected = group === "overrides" ? overrides : pkg[group];
  if (!isDeepStrictEqual(expected ?? {}, locked ?? {})) {
    console.error(`preflight: ${group} differ between package.json and bun.lock (stale lockfile). ${FIX}`);
    process.exit(1);
  }
}

// Direct dependencies are required at the root. An optional or transitive
// override may be absent there, but any installed root copy must match its pin.
for (const [name, version] of pinned) {
  const rel = `node_modules/${name}/package.json`;
  const path = new URL(`../${rel}`, import.meta.url);
  if (!existsSync(path)) {
    if (!Object.hasOwn(direct, name)) continue;
    console.error(`preflight: ${name} missing from node_modules (incomplete install). ${FIX}`);
    process.exit(1);
  }
  try {
    const installed = JSON.parse(readText(rel));
    if (installed.version !== version) {
      console.error(
        `preflight: ${name} installed at ${installed.version} but package.json pins ${version} (stale node_modules). ${FIX}`,
      );
      process.exit(1);
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`preflight: could not parse '${rel}': ${reason(error)}. ${FIX}`);
      process.exit(1);
    }
    throw error;
  }
}
