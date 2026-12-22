import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nearestFlag } from "./cli.mjs";

// Each test starts several bun processes; the limit bounds a hang, not the work (5.2 s measured on a
// host at load 70, past the 5 s default).
vi.setConfig({ testTimeout: 60_000 });

const CLI = resolve(import.meta.dirname, "cli.mjs");
const MIGRATE = resolve(import.meta.dirname, "migrate.ts");
const GUARD = resolve(import.meta.dirname, "guard-context.mjs");
const RELEASE = resolve(import.meta.dirname, "release-check.mjs");
const SBOM = resolve(import.meta.dirname, "sbom.mjs");
const VERSION = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string }
).version;
const run = (script: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync("bun", [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

let scratch: string | undefined;
afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

it("suggests the closest flag, then a shared prefix, else nothing", () => {
  const flags = ["--history", "--help", "--version"];
  expect(nearestFlag("--hel", flags)).toBe("--help");
  expect(nearestFlag("--histroy", flags)).toBe("--history");
  expect(nearestFlag("--hist", flags)).toBe("--history");
  expect(nearestFlag("--versions-please", flags)).toBe("--version");
  for (const arg of ["--bogus", "--", "-h", "help", ""]) expect(nearestFlag(arg, flags), arg).toBeUndefined();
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

  it.each([
    { args: ["--bogus"], message: "unknown argument '--bogus'" },
    { args: ["--resum"], message: "Did you mean '--resume'?" },
    { args: ["--resume", "--resume"], message: "duplicate argument '--resume'" },
    { args: ["--help", "foo"], message: "unexpected argument 'foo'" },
    { args: ["--version", "x"], message: "unexpected argument 'x'" },
    { args: ["--resume", "--help"], message: "unexpected argument '--resume'" },
    { args: ["--json", "--version"], message: "unexpected argument '--json'" },
  ])("rejects $args with usage error 2 on stderr", ({ args, message }) => {
    const r = run(MIGRATE, args, { PASEO_CLI: "/nonexistent/paseo-xyz" });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Usage:");
    expect(r.stderr).toContain(message);
    expect(r.stderr).not.toContain("Did you mean '--help'?");
    expect(r.stderr).not.toContain("Did you mean '--version'?");
    if (!args.includes("--json")) expect(() => JSON.parse(r.stderr.trim())).toThrow();
  });

  it("emits an error object with kind/message/hint on stderr for --json runtime failures", () => {
    const r = run(MIGRATE, ["--json"], { PASEO_CLI: "/nonexistent/paseo-xyz" });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    const err = JSON.parse(r.stderr.trim()) as { kind?: unknown; message?: unknown; hint?: unknown };
    expect(err.kind).toBe("error");
    expect(typeof err.message).toBe("string");
    expect(err.hint).toBe("see docs/migration.md");
  });

  it("appends a JSON usage object as the last stderr line for --json usage errors", () => {
    for (const args of [
      ["--json", "--bogus"],
      ["--json", "--resume", "--resume"],
    ]) {
      const r = run(MIGRATE, args, { PASEO_CLI: "/nonexistent/paseo-xyz" });
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("Usage:");
      const last = r.stderr.trimEnd().split("\n").at(-1);
      const err = JSON.parse(last ?? "") as { kind?: unknown; message?: unknown; hint?: unknown };
      expect(err.kind).toBe("usage");
      expect(typeof err.message).toBe("string");
      expect(err.hint).toBe("see --help");
    }
  });

  it("reports a missing paseo CLI on stderr with exit 1 and empty stdout", () => {
    const r = run(MIGRATE, [], { PASEO_CLI: "/nonexistent/paseo-xyz", PASEO_HOME: "/nonexistent/home-xyz" });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Could not list plugins");
  });

  it("fails fast on a set-but-blank PASEO_CLI instead of silently using the default", () => {
    for (const blank of ["", "   "]) {
      const r = run(MIGRATE, [], { PASEO_CLI: blank, PASEO_HOME: "/nonexistent/home-xyz" });
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("PASEO_CLI is set but blank");
    }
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
    expect(run(GUARD, ["--help", "extra"]).stderr).toContain("unexpected argument 'extra'");
    expect(run(GUARD, ["--version", "extra"]).stderr).toContain("unexpected argument 'extra'");
    // `--hel` is closest to `--help`, not to the longer `--history` prefix peer.
    expect(run(GUARD, ["--hel"]).stderr).toContain("Did you mean '--help'?");
    expect(run(GUARD, ["--hist"]).stderr).toContain("Did you mean '--history'?");
    expect(run(GUARD, ["--history", ""]).status).toBe(2);
  });

  it("accepts --history=<base> and a bare -- separator", () => {
    expect(run(GUARD, ["--history=HEAD~1"]).status).toBe(0);
    expect(run(GUARD, ["--"]).status).toBe(0);
    for (const args of [["--history="], ["--history=--upload-pack=x"], ["--history=HEAD", "extra"]]) {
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
    expect(run(RELEASE, ["--help", "extra"]).stderr).toContain("unexpected argument 'extra'");
    expect(run(RELEASE, ["--version", "extra"]).stderr).toContain("unexpected argument 'extra'");
  });

  it("requires the version tag and a matching Paseo floor in the latest release", async () => {
    // Fixture repo: release-check resolves package.json/SECURITY.md/CHANGELOG.md
    // relative to its own location, so copy the script beside copies of them.
    const root = await mkdtemp(join(tmpdir(), "release-check-"));
    scratch = root;
    const scriptsDir = join(root, "scripts");
    await mkdir(scriptsDir, { recursive: true });
    await copyFile(RELEASE, join(scriptsDir, "release-check.mjs"));
    await copyFile(CLI, join(scriptsDir, "cli.mjs"));
    for (const name of ["package.json", "SECURITY.md", "CHANGELOG.md", "paseo-plugin.json"]) {
      await copyFile(resolve(import.meta.dirname, "..", name), join(root, name));
    }
    const git = (args: string[]) =>
      spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
    expect(git(["init", "-q"]).status).toBe(0);
    expect(git(["add", "-A"]).status).toBe(0);
    expect(git(["commit", "-q", "-m", "fixture"]).status).toBe(0);
    const script = join(scriptsDir, "release-check.mjs");
    const missing = run(script, []);
    expect(missing.status, missing.stderr).toBe(1);
    expect(missing.stderr).toContain(`v${VERSION} is missing`);
    expect(git(["tag", `v${VERSION}`]).status).toBe(0);
    const tagged = run(script, []);
    expect(tagged.status, tagged.stderr).toBe(0);
    expect(tagged.stdout).toBe("");
    expect(tagged.stderr).toBe("");
    const manifestPath = join(root, "paseo-plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { requirements: { paseo: string } };
    const changelogPath = join(root, "CHANGELOG.md");
    const changelog = readFileSync(changelogPath, "utf8");
    await writeFile(
      changelogPath,
      `## [Unreleased]\n\n## [${VERSION}]\n\n## [0.0.0]\n\n- Minimum Paseo is still ${manifest.requirements.paseo.slice(2)}.\n`,
    );
    const missingFloor = run(script, []);
    expect(missingFloor.status).toBe(1);
    expect(missingFloor.stderr).toContain("latest release does not pin its Paseo floor");
    await writeFile(changelogPath, changelog);

    manifest.requirements.paseo = ">=0.99.0";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const drifted = run(script, []);
    expect(drifted.status).toBe(1);
    expect(drifted.stderr).toContain("Paseo floor 0.99.0 != CHANGELOG.md latest-release pin");
    // A corrupt manifest is a clean exit 1 on stderr, not a Bun stack dump.
    await writeFile(manifestPath, "{ not json");
    const corrupt = run(script, []);
    expect(corrupt.status).toBe(1);
    expect(corrupt.stdout).toBe("");
    expect(corrupt.stderr).toContain("could not parse '../paseo-plugin.json'");
    expect(corrupt.stderr).not.toContain("at ");
    expect(corrupt.stderr).not.toContain("Bun v");
  });
});

describe("sbom CLI", () => {
  it("prints help and version to stdout, exit 0", () => {
    for (const args of [["--help"], ["-h"]]) {
      const help = run(SBOM, args);
      expect(help.status, args.join(" ")).toBe(0);
      expect(help.stdout).toContain("Usage:");
      expect(help.stdout).toContain("--out");
      expect(help.stderr).toBe("");
    }
    const ver = run(SBOM, ["--version"]);
    expect(ver.status).toBe(0);
    expect(ver.stdout).toMatch(new RegExp(`^sbom ${VERSION.replaceAll(".", "\\.")} `));
    expect(ver.stderr).toBe("");
  });

  it("rejects unknown, bare, duplicate, and flag-like arguments with exit 2 on stderr", () => {
    for (const args of [
      ["--bogus"],
      ["--hel"],
      ["--out"],
      ["-o"],
      ["--out="],
      ["--out", "--help"],
      ["--out", "a.json", "--out", "b.json"],
      ["a.json", "b.json"],
      ["--help", "extra"],
    ]) {
      const r = run(SBOM, args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("Usage:");
    }
    // Attached forms must not bypass the leading-dash path check.
    for (const args of [["-o-foo"], ["--out=-foo"], ["--out", "-foo"]]) {
      const r = run(SBOM, args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("must not start with '-'");
    }
    expect(run(SBOM, ["--help", "extra"]).stderr).toContain("unexpected argument 'extra'");
    expect(run(SBOM, ["--version", "extra"]).stderr).toContain("unexpected argument 'extra'");
    // Help after `--out <path>` names `--out` (the alone-rule offender), not its consumed value.
    expect(run(SBOM, ["--out", "a.json", "--help"]).stderr).toContain("unexpected argument '--out'");
    expect(run(SBOM, ["--hel"]).stderr).toContain("Did you mean '--help'?");
    for (const args of [["--out", ""], ["-o", ""], [""]]) {
      const r = run(SBOM, args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("requires a path");
    }
  });

  it("treats a bare '-' positional as stdout", () => {
    const r = run(SBOM, ["-"]);
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as { bomFormat: string }).bomFormat).toBe("CycloneDX");
    expect(r.stderr).toContain("-> stdout");
  });

  it("prints one JSON document to stdout with the count on stderr", () => {
    const r = run(SBOM, []);
    expect(r.status, r.stderr).toBe(0);
    const bom = JSON.parse(r.stdout) as { bomFormat: string; components: unknown[] };
    expect(bom.bomFormat).toBe("CycloneDX");
    expect(bom.components.length).toBeGreaterThan(0);
    expect(r.stderr).toContain(`${bom.components.length} components`);
  });

  it("writes --out, --out=<path>, and a positional path instead of stdout", async () => {
    scratch = await mkdtemp(join(tmpdir(), "zerosub-sbom-cli-"));
    const a = join(scratch, "a.json");
    const b = join(scratch, "b.json");
    const c = join(scratch, "c.json");
    for (const [args, file] of [
      [["--out", a], a],
      [[`--out=${b}`], b],
      [[c], c],
    ] as const) {
      const r = run(SBOM, [...args]);
      expect(r.status, args.join(" ")).toBe(0);
      expect(r.stdout).toBe("");
      expect((JSON.parse(readFileSync(file, "utf8")) as { bomFormat: string }).bomFormat).toBe("CycloneDX");
    }
  });

  it("reports an unwritable --out on stderr with exit 1 and no stack dump", () => {
    const r = run(SBOM, ["--out", "/nonexistent-dir-xyz/sbom.json"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("could not write");
    expect(r.stderr).not.toContain("at /");
  });

  it("reports missing checkout files without a stack dump", async () => {
    scratch = await mkdtemp(join(tmpdir(), "zerosub-cli-bare-"));
    await copyFile(CLI, join(scratch, "cli.mjs"));
    for (const [src, name] of [
      [SBOM, "sbom.mjs"],
      [GUARD, "guard-context.mjs"],
      [RELEASE, "release-check.mjs"],
    ] as const) {
      const bare = join(scratch, name);
      await copyFile(src, bare);
      for (const args of [["--version"], []] as const) {
        const r = run(bare, [...args]);
        if (name === "guard-context.mjs" && args.length === 0) continue; // cwd git, no file read
        expect(r.status, `${name} ${args.join(" ")}: ${r.stderr}`).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("could not read");
        expect(r.stderr).not.toContain("at ");
        expect(r.stderr).not.toContain("Bun v");
      }
    }
  });
});
