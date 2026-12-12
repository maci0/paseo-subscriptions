#!/usr/bin/env bun
// Rejects tracked or staged `.context/` paths at any depth. `--history <base>`
// checks every commit since `<base>`, including paths since removed. No local hook required.

import { execFileSync } from "node:child_process";

const git = (args) => execFileSync("git", args, { encoding: "utf8" });
const paths = (args) => git(args).split("\0").filter(Boolean);

// Match any complete `.context` path component, like `.gitignore`'s `.context/` rule.
const inContext = (path) => path.split("/").includes(".context");

const mode = process.argv[2];
if (mode === "--history") {
  const base = process.argv[3] ?? "origin/main";
  let commits;
  try {
    // Shallow clones may resolve `base..HEAD` with incomplete history.
    if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
      console.error("guard:context: this clone's history is incomplete (shallow); run `git fetch --unshallow` and retry.");
      process.exit(1);
    }
    commits = git(["rev-list", `${base}..HEAD`]).split("\n").map((line) => line.trim()).filter(Boolean);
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
    console.error("guard:context: .context paths exist in history since " + base + ":");
    for (const path of bad) console.error("  " + path);
    process.exit(1);
  }
  process.exit(0);
}

if (mode === undefined) {
  const bad = paths(["ls-files", "-z"]).filter(inContext); // tracked or staged: the index is the truth here
  if (bad.length > 0) {
    console.error("guard:context: .context paths are tracked or staged. Remove them from the index; never commit local scratch:");
    for (const path of bad) console.error("  " + path);
    process.exit(1);
  }
  process.exit(0);
}

console.error("usage: bun scripts/guard-context.mjs [--history <base>]");
process.exit(2);
