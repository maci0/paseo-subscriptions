import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "guard-context.mjs");
let repo: string;

const git = (...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Synthetic",
      "-c",
      "user.email=synthetic@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: repo, encoding: "utf8" },
  );
const put = async (path: string) => {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), "scratch\n");
};
/** The guard's exit status in the synthetic repository. */
const guard = (...args: string[]) => spawnSync("bun", [SCRIPT, ...args], { cwd: repo, encoding: "utf8" }).status;

// Each test spawns several git and bun processes; slow hosts need more than the default timeouts.
const TIMEOUT_MS = 60_000;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "zerosub-guard-"));
  git("init", "-q", "-b", "main");
  await put("README.md");
  git("add", "README.md");
  git("commit", "-q", "-m", "base");
  git("branch", "base");
}, TIMEOUT_MS);

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
}, TIMEOUT_MS);

describe("guard:context", () => {
  it(
    "looks at the whole repository from any folder",
    async () => {
      await put(".context/x");
      await put("client/y");
      git("add", "-f", ".");
      const inClient = (...args: string[]) =>
        spawnSync("bun", [SCRIPT, ...args], { cwd: join(repo, "client"), encoding: "utf8" }).status;
      expect(inClient()).toBe(1);
      git("commit", "-q", "-m", "scratch");
      expect(inClient("--history", "base")).toBe(1);
    },
    TIMEOUT_MS,
  );

  // Windows forbids newlines in filenames.
  const staged = [
    ".context/x",
    "client/.context/x",
    "a/b/.context/é",
    ...(process.platform === "win32" ? [] : ["client/.context/a\nb"]),
  ];
  it.each(staged)(
    "rejects a staged %j",
    async (path) => {
      await put(path);
      git("add", "-f", "--", path);
      expect(guard()).toBe(1);
    },
    TIMEOUT_MS,
  );

  it.each(["client/x.context/y", "client/context/y", "notes.context"])(
    "passes an ordinary staged %j",
    async (path) => {
      await put(path);
      git("add", "--", path);
      expect(guard()).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "rejects a nested .context path committed and removed again, while the index is clean",
    async () => {
      await put("client/.context/probe.mjs");
      git("add", "-f", "--", "client/.context/probe.mjs");
      git("commit", "-q", "-m", "scratch");
      git("rm", "-q", "--", "client/.context/probe.mjs");
      git("commit", "-q", "-m", "remove scratch");
      expect(guard()).toBe(0);
      expect(guard("--history", "base")).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    "passes a history with no .context path",
    async () => {
      await put("client/x.ts");
      git("add", "--", "client/x.ts");
      git("commit", "-q", "-m", "work");
      expect(guard("--history", "base")).toBe(0);
    },
    TIMEOUT_MS,
  );
});

describe("guard:history on a shallow clone", () => {
  it(
    "refuses to vouch for history it can't see, even with the base fetched",
    async () => {
      // One commit adds nested scratch; the next removes it.
      await put("client/.context/probe.mjs");
      git("add", "-f", "--", "client/.context/probe.mjs");
      git("commit", "-q", "-m", "scratch");
      git("rm", "-q", "--", "client/.context/probe.mjs");
      git("commit", "-q", "-m", "remove scratch");
      await put("client/x.ts");
      git("add", "--", "client/x.ts");
      git("commit", "-q", "-m", "work");
      const source = repo;
      const clone = await mkdtemp(join(tmpdir(), "zerosub-guard-shallow-"));
      try {
        execFileSync("git", ["clone", "-q", "--depth=1", `file://${source}`, clone]);
        execFileSync("git", ["-C", clone, "fetch", "-q", "--depth=1", "origin", "refs/heads/base:refs/heads/base"]);
        repo = clone;
        expect(git("rev-parse", "--is-shallow-repository").trim()).toBe("true");
        expect(guard("--history", "base")).toBe(1);
        expect(guard()).toBe(0);
      } finally {
        repo = source;
        await rm(clone, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS,
  ); // a dozen git processes; slow under the parallel full suite
});
