#!/usr/bin/env bun
// Fails when the places that name the release disagree: package.json `version`,
// SECURITY.md "current release", CHANGELOG.md's latest heading, the
// v<version> git tag, and paseo-plugin.json's Paseo floor against the one
// CHANGELOG compatibility notes pin. Skips the tag outside a git checkout
// (exported tarball). Read-only; prints nothing on success.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { answerInfoFlag, argumentProblem, cliArgs, reason, usageError } from "./cli.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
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

const args = cliArgs();
answerInfoFlag("release-check", USAGE, args);
if (args.length > 0) usageError("release-check", USAGE, argumentProblem(args, 0));

/** @param {string} rel @returns {string} */
const read = (rel) => {
  try {
    return readFileSync(new URL(rel, import.meta.url), "utf8");
  } catch (error) {
    console.error(`release-check: could not read '${rel}': ${reason(error)}`);
    process.exit(1);
  }
};
/** @param {string} rel @returns {any} */
const readJson = (rel) => {
  const text = read(rel);
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error(`release-check: could not parse '${rel}': ${reason(error)}`);
    process.exit(1);
  }
};

const { version } = readJson("../package.json");
/** @type {string[]} */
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

// paseo-plugin.json holds the floor the daemon enforces at install; the
// Unreleased or latest release Compatibility notes must name it.
const manifest = readJson("../paseo-plugin.json");
const floor = manifest?.requirements?.paseo;
const floorMatch = /^>=(\d+\.\d+\.\d+)$/.exec(typeof floor === "string" ? floor : "");
if (!floorMatch)
  problems.push(`paseo-plugin.json: requirements.paseo ${JSON.stringify(floor)} is not a '>=X.Y.Z' floor.`);
else if (heading) {
  const latest = changelog.slice(heading.index + heading[0].length).split(/^## \[/m, 1)[0] ?? "";
  const unreleased = changelog.slice(0, heading.index).split(/^## \[Unreleased\]/m)[1] ?? "";
  const compatibility = /Minimum Paseo is(?: still)?\s+(\d+\.\d+\.\d+)/;
  const pinned = compatibility.exec(unreleased) ?? compatibility.exec(latest);
  if (!pinned)
    problems.push("CHANGELOG.md: latest release does not pin its Paseo floor ('Minimum Paseo is still X.Y.Z').");
  else if (pinned[1] !== floorMatch[1])
    problems.push(`paseo-plugin.json: Paseo floor ${floorMatch[1]} != CHANGELOG.md compatibility pin ${pinned[1]}.`);
}

/** @param {string[]} gitArgs */
const git = (gitArgs) =>
  execFileSync("git", gitArgs, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
let tagged = true;
try {
  // An exported tarball has no repository to hold a tag.
  git(["rev-parse", "--git-dir"]);
  tagged = git(["tag", "-l", `v${version}`]) !== "";
} catch {
  // No git or no repository: only the files above are checked.
}
if (!tagged) problems.push(`git tag: v${version} is missing; tag the release before publishing.`);

if (problems.length > 0) {
  console.error("release-check: release files disagree:");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
