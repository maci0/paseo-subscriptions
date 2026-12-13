#!/usr/bin/env bun
// Rejects tracked or staged `.context/` paths at any depth. `--history <base>`
// checks every commit since `<base>`, including paths since removed. No local hook required.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** @param {string[]} args */
const git = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/** @param {string[]} args @returns {string[]} */
const paths = (args) => git(args).split("\0").filter(Boolean);

// Match any complete `.context` path component, like `.gitignore`'s `.context/` rule.
/** @param {string} path */
const inContext = (path) => path.split("/").includes(".context");

/**
 * CLI declaration (clispec): exit 0 pass, 1 guard failure (found paths, shallow
 * clone, or git could not be run), 2 usage error. Silent on success; every
 * diagnostic, including git's own stderr, goes to stderr only.
 * Effects: read_only. `--history [base]` defaults base to `origin/main`.
 * No output format flag, pagination, field selector, schema subcommand, or
 * terminal requirement: a boolean verdict, never prompts, runs unattended.
 */
const USAGE = `Usage: bun scripts/guard-context.mjs [--history [<base>]]
       bun scripts/guard-context.mjs --help | --version
       bun run guard:context [-- --history [<base>]]
       bun run guard:history [-- <base>]

Reject tracked or staged .context/ paths at any depth. Silent on success.

Modes:
  (none)             Check tracked/staged paths in the index (exit 1 if any .context/ path)
  --history [<base>] Check every commit since <base> (default: origin/main),
                     including paths since removed (--history=<base> also accepted)

Options:
  --help, -h   Print this help to stdout and exit 0
  --version    Print the guard script version to stdout and exit 0

Exit codes: 0 pass, 1 guard failure, 2 usage error.
Effects: read_only. See docs/development.md.`;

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
  console.log(`guard-context ${readVersion("guard-context")} (paseo-subscriptions)`);
  process.exit(0);
}

let mode = args[0];
/** @type {string | undefined} */
let historyBase;
/** @type {string | undefined} */
let historyEq;
if (mode?.startsWith("--history=")) {
  historyEq = mode.slice("--history=".length);
  mode = "--history";
  if (args.length > 1) {
    console.error(`guard-context: unexpected argument '${args[1]}'`);
    console.error(USAGE);
    process.exit(2);
  }
}
if (mode === "--history") {
  if (historyEq !== undefined) {
    if (!historyEq || historyEq.startsWith("-")) {
      console.error(`guard-context: --history base must not be empty or start with '-': '${historyEq}'`);
      console.error(USAGE);
      process.exit(2);
    }
    historyBase = historyEq;
  } else {
    if (args.length > 2) {
      console.error(`guard-context: unexpected argument '${args[2]}'`);
      console.error(USAGE);
      process.exit(2);
    }
    const base = args[1] ?? "origin/main";
    if (!base || base.startsWith("-")) {
      console.error(`guard-context: --history base must not be empty or start with '-': '${base}'`);
      console.error(USAGE);
      process.exit(2);
    }
    historyBase = base;
  }
  const base = historyBase;
  let commits;
  try {
    // Shallow clones may resolve `base..HEAD` with incomplete history.
    if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
      console.error(
        "guard:context: this clone's history is incomplete (shallow); run `git fetch --unshallow` and retry.",
      );
      process.exit(1);
    }
    commits = git(["rev-list", `${base}..HEAD`])
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    console.error(`guard:context: couldn't list commits since ${base}; run from a clone of the repository.`);
    process.exit(1);
  }
  const bad = new Set();
  for (const commit of commits) {
    for (const path of paths(["ls-tree", "-z", "-r", "--name-only", commit])) {
      if (inContext(path)) bad.add(path);
    }
  }
  if (bad.size > 0) {
    console.error(`guard:context: .context paths exist in history since ${base}:`);
    for (const path of bad) console.error(`  ${path}`);
    process.exit(1);
  }
  process.exit(0);
}

if (mode === undefined) {
  let bad;
  try {
    bad = paths(["ls-files", "-z"]).filter(inContext); // tracked or staged: the index is the truth here
  } catch {
    console.error("guard:context: couldn't list tracked files; run from a clone of the repository.");
    process.exit(1);
  }
  if (bad.length > 0) {
    console.error(
      "guard:context: .context paths are tracked or staged. Remove them from the index; never commit local scratch:",
    );
    for (const path of bad) console.error(`  ${path}`);
    process.exit(1);
  }
  process.exit(0);
}

{
  const suggestion = mode ? near(mode, ["--help", "--version", "--history"]) : undefined;
  const extra = args.length > 1 ? args[1] : undefined;
  // `--help extra` / `--version extra` share this path: the first arg is only
  // valid alone, so name the extra argument instead of calling it unknown.
  if ((mode === "--help" || mode === "-h" || mode === "--version") && extra !== undefined) {
    console.error(`guard-context: unexpected argument '${extra}'`);
  } else {
    console.error(`guard-context: unknown argument '${mode}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`);
  }
  console.error(USAGE);
  process.exit(2);
}
