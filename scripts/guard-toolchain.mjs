#!/usr/bin/env bun
// Fails (exit 1, diagnostics on stderr) when the `bun`/`node` on PATH do not
// match the exact pins in `.bun-version`/`.nvmrc` — the same assertion CI
// runs (.github/workflows/ci.yml "Verify toolchain pins"). First step of
// `bun run verify`, so a green local run means the same toolchain as CI
// instead of whatever patch versions happen to be installed. Read-only.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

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
        cur[i] = Math.min((prev[i] ?? Infinity) + 1, (cur[i - 1] ?? Infinity) + (bad[j - 1] === flag[i - 1] ? 0 : 1));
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
  console.log(`guard-toolchain ${readVersion("guard-toolchain")} (paseo-subscriptions)`);
  process.exit(0);
}
if (args.length > 0) {
  const [bad, extra] = args;
  if ((bad === "--help" || bad === "-h" || bad === "--version") && extra !== undefined) {
    console.error(`guard-toolchain: unexpected argument '${extra}'`);
  } else {
    const suggestion = bad ? near(bad, ["--help", "--version"]) : undefined;
    console.error(`guard-toolchain: unknown argument '${bad}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`);
  }
  console.error(USAGE);
  process.exit(2);
}

/** @param {string} rel @returns {string} */
const readPin = (rel) => {
  try {
    return readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").trim();
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`guard:toolchain: could not read '${rel}': ${why} (run from a full checkout)`);
    process.exit(1);
  }
};
/** @param {string} bin @returns {string | undefined} */
const probe = (bin) => {
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    const why =
      code === "ENOENT"
        ? `'${bin}' not found on PATH`
        : error instanceof Error
          ? error.message.split("\n")[0]
          : String(error);
    console.error(`guard:toolchain: ${why}.`);
    return undefined;
  }
};

let failed = false;
const bunPin = readPin(".bun-version");
const bunFound = probe("bun");
if (bunFound !== undefined && bunFound !== bunPin) {
  console.error(
    `guard:toolchain: bun ${bunPin} expected (.bun-version), found ${bunFound}. ` +
      `Install Bun ${bunPin} (https://bun.sh) — do not edit bun.lock by hand.`,
  );
  failed = true;
} else if (bunFound === undefined) failed = true;

const nodePin = readPin(".nvmrc");
const nodeFound = probe("node");
if (nodeFound !== undefined && nodeFound !== `v${nodePin}`) {
  console.error(
    `guard:toolchain: node v${nodePin} expected (.nvmrc), found ${nodeFound}. ` +
      `Run \`nvm install\` then \`nvm use\` (reads .nvmrc), or install Node ${nodePin}.`,
  );
  failed = true;
} else if (nodeFound === undefined) failed = true;

process.exit(failed ? 1 : 0);
