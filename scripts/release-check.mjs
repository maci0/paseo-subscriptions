#!/usr/bin/env bun
// Fails (exit 1, diagnostics on stderr) when the release surfaces disagree:
// package.json `version`, SECURITY.md "current release", CHANGELOG.md latest
// heading, and the v<version> git tag. Inside a git checkout the tag must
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

Fail when package.json, SECURITY.md, CHANGELOG.md and the v<version> tag
disagree on the current release. Inside a git checkout the tag must exist;
outside one the tag check is skipped. Silent on success.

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
  // `--help extra` / `--version extra` land here too: name the extra argument.
  if ((args[0] === "--help" || args[0] === "-h" || args[0] === "--version") && args.length > 1) {
    console.error(`release-check: unexpected argument '${args[1]}'`);
  } else {
    const unknown = args[0] ?? "";
    const near =
      unknown.length > 2
        ? ["--help", "--version"].find(
            (f) => f !== unknown && (f.startsWith(unknown.slice(0, 3)) || unknown.startsWith(f.slice(0, 3))),
          )
        : undefined;
    console.error(`release-check: unknown argument '${unknown}'${near ? `. Did you mean '${near}'?` : ""}`);
  }
  console.error(USAGE);
  process.exit(2);
}

/** @param {string} rel */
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
