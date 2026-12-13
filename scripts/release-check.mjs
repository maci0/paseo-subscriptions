#!/usr/bin/env bun
// Fails (exit 1, diagnostics on stderr) when the release surfaces disagree:
// package.json `version`, SECURITY.md "current release", CHANGELOG.md latest
// heading, and — when the v<version> tag exists locally — that tag.
// Version-less / untagged checkouts are fine: tag mismatch only fails when
// the tag is present. Read-only; prints nothing on success.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const USAGE = `Usage: bun scripts/release-check.mjs [--help | --version]
       bun run release:check

Fail when package.json, SECURITY.md, CHANGELOG.md and the v<version> tag
(if present locally) disagree on the current release. Silent on success.

Options:
  --help, -h   Print this help to stdout and exit 0
  --version    Print the release-check script version to stdout and exit 0

Exit codes: 0 pass, 1 mismatch, 2 usage error. Effects: read_only.`;

if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length === 1 && args[0] === "--version") {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  console.log(`release-check ${version} (paseo-subscriptions)`);
  process.exit(0);
}
if (args.length > 0) {
  const near =
    args[0].length > 2
      ? ["--help", "--version"].find(
          (f) => f !== args[0] && (f.startsWith(args[0].slice(0, 3)) || args[0].startsWith(f.slice(0, 3))),
        )
      : undefined;
  console.error(`release-check: unknown argument '${args[0]}'${near ? `. Did you mean '${near}'?` : ""}`);
  console.error(USAGE);
  process.exit(2);
}

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const { version } = JSON.parse(read("../package.json"));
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

let tag = null;
try {
  tag = execFileSync("git", ["tag", "-l", `v${version}`], { encoding: "utf8" }).trim() || null;
} catch {
  tag = null; // no git / no repo: package.json + docs still checked above
}
if (tag && tag !== `v${version}`) problems.push(`git tag: found ${tag}, expected v${version}.`);

if (problems.length > 0) {
  console.error("release-check: release surfaces disagree:");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
process.exit(0);
