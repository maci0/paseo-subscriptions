#!/usr/bin/env bun
// Preflight for the contributor path: fail in under a second with the fix
// named, instead of a 75s `bun run test` run dying inside the SBOM/CLI
// suites. Catches the three fresh-clone states that otherwise surface as
// cryptic test failures: node_modules absent, bun.lock stale against
// package.json (a dep bump without reinstall), and an installed tree that
// no longer matches the lockfile (the overrides bump that left glob@7.2.3
// installed while the lockfile pinned 14.0.9 — 8 "no license found" SBOM
// failures that read like missing licenses, not a stale install).
// Read-only: never installs, never writes. Part of `bun run test` and
// `bun run verify`; run alone via `bun run preflight` or `bun scripts/preflight.mjs`.

import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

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

const args = process.argv.slice(2);
// End-of-options marker, as passed through `bun run -- <args>` (bun strips a
// leading `--`; node and a later `--` keep it). Drop only the first one.
const sep = args.indexOf("--");
if (sep !== -1) args.splice(sep, 1);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
/** @param {string} label @returns {string} */
const readVersion = (label) => {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return version;
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`${label}: could not read package.json: ${why}`);
    process.exit(1);
  }
};
/** @param {string} bad @param {string[]} flags @returns {string | undefined} */
const near = (bad, flags) => {
  if (!bad.startsWith("--") || bad.length <= 2) return undefined;
  /** @type {string | undefined} */
  let best;
  let bestDist = Infinity;
  for (const flag of flags) {
    let prev = Array.from({ length: flag.length + 1 }, (_, i) => i);
    for (let j = 1; j <= bad.length; j++) {
      const cur = [j];
      for (let i = 1; i <= flag.length; i++) {
        cur[i] = Math.min(
          (prev[i] ?? Infinity) + 1,
          (cur[i - 1] ?? Infinity) + 1,
          (prev[i - 1] ?? Infinity) + (bad[j - 1] === flag[i - 1] ? 0 : 1),
        );
      }
      prev = cur;
    }
    const dist = prev[flag.length] ?? Infinity;
    if (dist < bestDist) {
      bestDist = dist;
      best = flag;
    }
  }
  if (bestDist <= 2) return best;
  return flags.find((f) => f.startsWith(bad) || bad.startsWith(f));
};
if (args.length === 1 && args[0] === "--version") {
  console.log(`preflight ${readVersion("preflight")} (paseo-subscriptions)`);
  process.exit(0);
}
if (args.length > 0) {
  const [bad, extra] = args;
  if ((bad === "--help" || bad === "-h" || bad === "--version") && extra !== undefined) {
    console.error(`preflight: unexpected argument '${extra}'`);
  } else {
    const suggestion = bad ? near(bad, ["--help", "--version"]) : undefined;
    console.error(`preflight: unknown argument '${bad}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`);
  }
  console.error(USAGE);
  process.exit(2);
}

const FIX =
  "Run `bun install --frozen-lockfile` first (fix the Bun/Node version per .bun-version/.nvmrc if it fails with a lockfile mismatch; never edit bun.lock by hand).";

/** @param {string} rel @returns {string} */
const readText = (rel) => {
  try {
    return readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`preflight: could not read '${rel}': ${why} (run from a full checkout)`);
    process.exit(1);
  }
};
/** @param {string} rel @returns {unknown} */
const readJson = (rel) => {
  try {
    return JSON.parse(readText(rel));
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`preflight: could not parse '${rel}': ${error.message.split("\n")[0]}`);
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
  const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`preflight: could not parse 'bun.lock': ${why}`);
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
      console.error(`preflight: could not parse '${rel}': ${error.message.split("\n")[0]}. ${FIX}`);
      process.exit(1);
    }
    throw error;
  }
}
