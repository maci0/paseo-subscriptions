#!/usr/bin/env bun
// Fails when the `bun`/`node` on PATH do not match the exact pins in
// `.bun-version`/`.nvmrc`. First step of `bun run verify`, so a green local
// run used the same toolchain as CI. Read-only.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { answerInfoFlag, argumentProblem, cliArgs, reason, usageError } from "./cli.mjs";

/**
 * CLI declaration (clispec): exit 0 pass, 1 mismatch or missing tool/pin,
 * 2 usage error. Silent on success; diagnostics go to stderr only.
 * Effects: read_only (spawns `bun --version` / `node --version`).
 */
const USAGE = `Usage: bun scripts/guard-toolchain.mjs [--help | --version]
       bun run guard:toolchain

Fail when the bun or node on PATH differs from the exact version pinned in
.bun-version / .nvmrc. Silent on success.

Options:
  --help, -h   Print this help to stdout and exit 0
  --version    Print the guard script version to stdout and exit 0

Exit codes: 0 pass, 1 mismatch, 2 usage error. Effects: read_only.`;

const args = cliArgs();
answerInfoFlag("guard-toolchain", USAGE, args);
if (args.length > 0) usageError("guard-toolchain", USAGE, argumentProblem(args, 0));

/** @param {string} rel @returns {string} */
const readPin = (rel) => {
  try {
    return readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").trim();
  } catch (error) {
    console.error(`guard:toolchain: could not read '${rel}': ${reason(error)} (run from a full checkout)`);
    process.exit(1);
  }
};
/** @param {string} bin @returns {string | undefined} */
const probe = (bin) => {
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    const why = missing ? `'${bin}' not found on PATH` : reason(error);
    console.error(`guard:toolchain: ${why}.`);
    return undefined;
  }
};

const bunPin = readPin(".bun-version");
const bunFound = probe("bun");
if (bunFound !== undefined && bunFound !== bunPin) {
  console.error(
    `guard:toolchain: bun ${bunPin} expected (.bun-version), found ${bunFound}. ` +
      `Install Bun ${bunPin} (https://bun.sh); do not edit bun.lock by hand.`,
  );
}

const nodePin = `v${readPin(".nvmrc")}`;
const nodeFound = probe("node");
if (nodeFound !== undefined && nodeFound !== nodePin) {
  console.error(
    `guard:toolchain: node ${nodePin} expected (.nvmrc), found ${nodeFound}. ` +
      `Run \`nvm install\` then \`nvm use\` (reads .nvmrc), or install Node ${nodePin}.`,
  );
}

process.exit(bunFound === bunPin && nodeFound === nodePin ? 0 : 1);
