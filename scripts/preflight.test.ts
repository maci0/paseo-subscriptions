import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The preflight probes the real install tree by design: it must catch a
 * stale `node_modules` (the overrides bump that left glob@7.2.3 installed
 * while the lockfile pinned 14.0.9) with a named fix in under a second,
 * instead of eight SBOM/CLI test failures after a 75s run. Fake trees
 * replay fixed package.json versions so the verdict does not depend on
 * the host install.
 */

const SCRIPT = resolve(import.meta.dirname, "preflight.mjs");

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-preflight-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function fakeRepo(opts: {
  installedGlob?: string;
  lockGlob?: string;
  workspaceGlob?: string;
  qualified?: boolean;
  withModules?: boolean;
}): Promise<string> {
  const repo = join(dir, "repo");
  await mkdir(join(repo, "scripts"), { recursive: true });
  await cp(SCRIPT, join(repo, "scripts", "preflight.mjs"));
  await cp(resolve(import.meta.dirname, "cli.mjs"), join(repo, "scripts", "cli.mjs"));
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({
      name: "x",
      version: "0.0.0",
      dependencies: { glob: "14.0.9" },
      overrides: opts.qualified ? { "glob@14.0.8": "14.0.9" } : { glob: "14.0.9" },
    }),
  );
  const lockGlob = opts.lockGlob ?? "14.0.9";
  await writeFile(
    join(repo, "bun.lock"),
    JSON.stringify({
      lockfileVersion: opts.qualified ? 3 : 2,
      workspaces: { "": { dependencies: { glob: opts.workspaceGlob ?? lockGlob } } },
      overrides: opts.qualified ? { "glob@14.0.8": { ".": "14.0.9" } } : { glob: "14.0.9" },
      packages: { glob: [`glob@${lockGlob}`, "", {}, "sha512-x"] },
    }),
  );
  if (opts.withModules !== false) {
    await mkdir(join(repo, "node_modules", "glob"), { recursive: true });
    await writeFile(
      join(repo, "node_modules", "glob", "package.json"),
      JSON.stringify({ name: "glob", version: opts.installedGlob ?? "14.0.9" }),
    );
  }
  return join(repo, "scripts", "preflight.mjs");
}

function run(script: string, args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

describe("preflight", () => {
  it("resolves a version-specific override to the installed package name", async () => {
    const script = await fakeRepo({ qualified: true });
    const result = run(script);
    expect(result.status, result.stderr).toBe(0);
  });

  it("passes when the install matches the pins", async () => {
    const script = await fakeRepo({});
    const result = run(script);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("names the fix when node_modules is missing", async () => {
    const script = await fakeRepo({ withModules: false });
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("node_modules missing");
    expect(result.stderr).toContain("bun install --frozen-lockfile");
  });

  it("names the fix when the installed tree is stale", async () => {
    const script = await fakeRepo({ installedGlob: "7.2.3" });
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("glob installed at 7.2.3 but package.json pins 14.0.9");
    expect(result.stderr).toContain("stale node_modules");
  });

  it("fails when a direct dependency is missing from an existing node_modules", async () => {
    const script = await fakeRepo({});
    await rm(join(dir, "repo", "node_modules", "glob"), { recursive: true });
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("glob missing from node_modules");
    expect(result.stderr).toContain("bun install --frozen-lockfile");
  });

  it("names the fix when the lockfile is stale against package.json", async () => {
    const script = await fakeRepo({ lockGlob: "7.2.3" });
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("glob@14.0.9 pinned in package.json but missing from bun.lock");
  });

  it("fails on stale workspace dependencies even when the lockfile contains the pinned version", async () => {
    const script = await fakeRepo({ workspaceGlob: "7.2.3" });
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dependencies differ between package.json and bun.lock");
  });

  it("prints usage for --help and rejects unknown flags with exit 2", async () => {
    const script = await fakeRepo({});
    const help = run(script, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: bun scripts/preflight.mjs");
    const bad = run(script, ["--versio"]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Did you mean '--version'?");
  });
});
