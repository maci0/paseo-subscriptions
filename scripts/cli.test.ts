import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MIGRATE = resolve(HERE, "migrate.ts");
const GUARD = resolve(HERE, "guard-context.mjs");
const RELEASE = resolve(HERE, "release-check.mjs");
const VERSION = (JSON.parse(readFileSync(resolve(HERE, "..", "package.json"), "utf8")) as { version: string }).version;
const run = (script: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync("bun", [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

let scratch: string | undefined;
afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

describe("migrate CLI", () => {
  it("prints help to stdout, exit 0, without invoking paseo", () => {
    const r = run(MIGRATE, ["--help"], { PASEO_CLI: "/nonexistent/paseo-xyz" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Usage:");
    expect(r.stdout).toContain("--resume");
    expect(r.stderr).toBe("");
  });

  it("prints version to stdout, exit 0", () => {
    const r = run(MIGRATE, ["--version"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^migrate ${VERSION.replaceAll(".", "\\.")} `));
    expect(r.stderr).toBe("");
  });

  it("rejects unknown and duplicate arguments with usage error 2 on stderr", () => {
    for (const args of [["--bogus"], ["--resum"], ["--resume", "--resume"], ["--help", "foo"]]) {
      const r = run(MIGRATE, args, { PASEO_CLI: "/nonexistent/paseo-xyz" });
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("Usage:");
    }
  });

  it("reports a missing paseo CLI on stderr with exit 1 and empty stdout", () => {
    const r = run(MIGRATE, [], { PASEO_CLI: "/nonexistent/paseo-xyz", PASEO_HOME: "/nonexistent/home-xyz" });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Could not list plugins");
  });

  it("prints one parseable JSON document on stdout on success", async () => {
    scratch = await mkdtemp(join(tmpdir(), "zerosub-migrate-cli-"));
    const home = join(scratch, "home");
    const managed = join(home, "zerosub", "homes", "one");
    await mkdir(managed, { recursive: true });
    await writeFile(
      join(home, "zerosub", "state.json"),
      JSON.stringify({
        accounts: [
          { id: "one", family: "grok", label: "me", kind: "managed", home: managed, createdAt: "2026-09-01T00:00:00Z" },
        ],
        sessions: {},
      }),
    );
    const bin = join(scratch, "bin");
    await mkdir(bin, { recursive: true });
    const fake = join(bin, "paseo");
    await writeFile(fake, '#!/bin/sh\necho "[]"\n', { mode: 0o700 });
    const r = run(MIGRATE, [], { PASEO_HOME: home, PATH: `${bin}:${process.env.PATH}` });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      accounts: 1,
      sessions: 0,
      target: join(home, "paseo-subscriptions", "data"),
    });
    expect(r.stderr).toBe("");
  });
});

describe("guard-context CLI", () => {
  it("prints help to stdout, exit 0", () => {
    const r = run(GUARD, ["--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Usage:");
    expect(r.stderr).toBe("");
  });

  it("prints version to stdout, exit 0", () => {
    const r = run(GUARD, ["--version"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^guard-context ${VERSION.replaceAll(".", "\\.")} `));
    expect(r.stderr).toBe("");
  });

  it("rejects unknown arguments and extra --history operands with exit 2", () => {
    for (const args of [["--bogus"], ["--histroy"], ["--history", "HEAD", "extra"], ["--history", "--upload-pack=x"]]) {
      const r = run(GUARD, args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("Usage:");
    }
  });
});

describe("release-check CLI", () => {
  it("prints help and version to stdout, exit 0", () => {
    const help = run(RELEASE, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(help.stderr).toBe("");
    const ver = run(RELEASE, ["--version"]);
    expect(ver.status).toBe(0);
    expect(ver.stdout).toMatch(new RegExp(`^release-check ${VERSION.replaceAll(".", "\\.")} `));
    expect(ver.stderr).toBe("");
  });

  it("rejects unknown arguments with exit 2", () => {
    const r = run(RELEASE, ["--bogus"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Usage:");
  });

  it("passes when package.json, SECURITY.md and CHANGELOG.md agree", () => {
    const r = run(RELEASE, []);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});
