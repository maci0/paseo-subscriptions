import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The guard probes the real `bun`/`node` on PATH by design: it must catch a
 * wrong-patch install (the exact-pin CI step) with a named fix, not a
 * cryptic lockfile mismatch later. Fake bins replay fixed --version output
 * so the verdict does not depend on the host toolchain.
 */

const SCRIPT = resolve(import.meta.dirname, "guard-toolchain.mjs");
const BUN_VERSION = "1.4.5";
const NODE_VERSION = "22.20.0";
const realBun = process.execPath;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-toolchain-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function fakeBin(name: string, version: string): Promise<void> {
  const shim = join(dir, name);
  await writeFile(
    shim,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexec "${realBun}" "$@"\n`,
  );
  await chmod(shim, 0o755);
}

async function copyScript(): Promise<string> {
  const repo = join(dir, "repo");
  await mkdir(join(repo, "scripts"), { recursive: true });
  await cp(SCRIPT, join(repo, "scripts", "guard-toolchain.mjs"));
  await cp(resolve(import.meta.dirname, "cli.mjs"), join(repo, "scripts", "cli.mjs"));
  await writeFile(join(repo, ".bun-version"), `${BUN_VERSION}\n`);
  await writeFile(join(repo, ".nvmrc"), `${NODE_VERSION}\n`);
  await writeFile(join(repo, "package.json"), JSON.stringify({ name: "x", version: "0.0.0" }));
  return join(repo, "scripts", "guard-toolchain.mjs");
}

function run(script: string, args: string[] = []) {
  return spawnSync(realBun, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
  });
}

describe("guard:toolchain", () => {
  it("passes when bun and node match the pins", async () => {
    const script = await copyScript();
    await fakeBin("bun", BUN_VERSION);
    await fakeBin("node", `v${NODE_VERSION}`);
    const result = run(script);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("names the fix when node drifts from the pin", async () => {
    const script = await copyScript();
    await fakeBin("bun", BUN_VERSION);
    await fakeBin("node", "v22.23.4");
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`node v${NODE_VERSION} expected (.nvmrc), found v22.23.4`);
    expect(result.stderr).toContain("nvm install");
    expect(result.stderr).toContain("nvm use");
  });

  it("names the fix when bun drifts from the pin", async () => {
    const script = await copyScript();
    await fakeBin("bun", "1.4.4");
    await fakeBin("node", `v${NODE_VERSION}`);
    const result = run(script);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`bun ${BUN_VERSION} expected (.bun-version), found 1.4.4`);
  });

  it("suggests the flag a transposed argument meant", () => {
    const result = run(SCRIPT, ["--hlep"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown argument '--hlep'. Did you mean '--help'?");
  });
});
