#!/usr/bin/env bun
// Fails (exit 1, diagnostics on stderr) when the release surfaces disagree:
// package.json `version`, SECURITY.md "current release", CHANGELOG.md latest
// heading, the v<version> git tag, and paseo-plugin.json's Paseo floor
// against the version CHANGELOG's latest release pins. Inside a git checkout the tag must
// exist and match — a released version with no tag would otherwise pass
// silently. Outside a git checkout (exported tarball) the tag check is
// skipped because there is no tag to read. Read-only; prints nothing on
// success.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
// End-of-options marker (see guard-context.mjs): drop only the first `--`.
const sep = args.indexOf("--");
if (sep !== -1) args.splice(sep, 1);
const USAGE = `Usage: bun scripts/release-check.mjs [--help | --version]
       bun run release:check

Fail when package.json, SECURITY.md, CHANGELOG.md, paseo-plugin.json and
the v<version> tag disagree on the current release (including the Paseo
floor the CHANGELOG pins). Inside a git checkout the tag must exist;
outside one the tag check is skipped. Silent on success.

Options:
  --help, -h   Print this help to stdout and exit 0
  --version    Print the release-check script version to stdout and exit 0

Exit codes: 0 pass, 1 mismatch, 2 usage error. Effects: read_only.`;

if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
/** @param {string} rel @returns {string} */
const safeRead = (rel) => {
  try {
    return readFileSync(new URL(rel, import.meta.url), "utf8");
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`release-check: could not read '${rel}': ${why}`);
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
  try {
    const { version } = JSON.parse(safeRead("../package.json"));
    console.log(`release-check ${version} (paseo-subscriptions)`);
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`release-check: could not read '../package.json': ${error.message.split("\n")[0]}`);
      process.exit(1);
    }
    throw error;
  }
  process.exit(0);
}
if (args.length > 0) {
  // `--help extra` / `--version extra` land here too: name the extra argument.
  if ((args[0] === "--help" || args[0] === "-h" || args[0] === "--version") && args.length > 1) {
    console.error(`release-check: unexpected argument '${args[1]}'`);
  } else {
    const unknown = args[0] ?? "";
    const suggestion = near(unknown, ["--help", "--version"]);
    console.error(`release-check: unknown argument '${unknown}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`);
  }
  console.error(USAGE);
  process.exit(2);
}

/** @param {string} rel */
const read = (rel) => safeRead(rel);
let version;
try {
  ({ version } = JSON.parse(read("../package.json")));
} catch (error) {
  const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`release-check: could not read '../package.json': ${why}`);
  process.exit(1);
}
const problems = [];

const security = read("../SECURITY.md");
const securityMatch = /current release is (\d+\.\d+\.\d+)/.exec(security);
if (!securityMatch) problems.push("SECURITY.md: no 'current release is X.Y.Z' line (see Supported versions).");
else if (securityMatch[1] !== version)
  problems.push(`SECURITY.md: current release ${securityMatch[1]} != package.json ${version}.`);

const changelog = read("../CHANGELOG.md");
const heading = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog);
if (!heading) problems.push("CHANGELOG.md: no '## [X.Y.Z]' release heading (only [Unreleased] exists).");
else if (heading[1] !== version)
  problems.push(`CHANGELOG.md: latest release ${heading[1]} != package.json ${version}.`);
if (!/^## \[Unreleased\]/m.test(changelog)) problems.push("CHANGELOG.md: missing '## [Unreleased]' section.");

// The Paseo floor the latest release was cut against: the CHANGELOG pins it
// in its Compatibility notes ("Minimum Paseo is still X.Y.Z"), and
// paseo-plugin.json is what the daemon actually enforces at install. A
// release that raises the floor without updating the other surface (or a
// hand-edited manifest) would otherwise ship with the notes claiming the
// old minimum still holds.
let manifest;
try {
  manifest = JSON.parse(read("../paseo-plugin.json"));
} catch (error) {
  const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`release-check: could not parse '../paseo-plugin.json': ${why}`);
  process.exit(1);
}
const floor = manifest?.requirements?.paseo;
const floorMatch = /^>=(\d+\.\d+\.\d+)$/.exec(typeof floor === "string" ? floor : "");
if (!floorMatch)
  problems.push(`paseo-plugin.json: requirements.paseo ${JSON.stringify(floor)} is not a '>=X.Y.Z' floor.`);
else if (heading) {
  const latest = changelog.slice(heading.index + heading[0].length).split(/^## \[/m, 1)[0] ?? "";
  const pinned = /Minimum Paseo is still\s+(\d+\.\d+\.\d+)/.exec(latest);
  if (!pinned)
    problems.push("CHANGELOG.md: latest release does not pin its Paseo floor ('Minimum Paseo is still X.Y.Z').");
  else if (pinned[1] !== floorMatch[1])
    problems.push(`paseo-plugin.json: Paseo floor ${floorMatch[1]} != CHANGELOG.md latest-release pin ${pinned[1]}.`);
}

let inRepo = false;
let tag = null;
try {
  // Run git in this checkout, not the caller's cwd, so the tag read is the
  // tag of the tree whose surfaces are being checked.
  execFileSync("git", ["rev-parse", "--git-dir"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  inRepo = true;
  tag = execFileSync("git", ["tag", "-l", `v${version}`], { cwd: REPO_ROOT, encoding: "utf8" }).trim() || null;
} catch {
  inRepo = false; // no git / no repo: package.json + docs still checked above
}
if (inRepo && !tag) problems.push(`git tag: v${version} is missing; tag the release before publishing.`);
else if (tag && tag !== `v${version}`) problems.push(`git tag: found ${tag}, expected v${version}.`);

if (problems.length > 0) {
  console.error("release-check: release surfaces disagree:");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
process.exit(0);
