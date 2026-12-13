import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findCli, hostCanReload, hostReload, Reopener } from "./reopen";

const executable = process.platform === "win32" ? "paseo.cmd" : "paseo";

describe("finding the paseo CLI", () => {
  let root: string | null = null;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    root = null;
  });

  // The Windows desktop app keeps `resources/` beside Paseo.exe, not above it.
  it("finds the CLI in the resources folder beside the app executable", async () => {
    root = mkdtempSync(join(tmpdir(), "zerosub-reopen-"));
    const app = join(root, "Paseo");
    mkdirSync(join(app, "resources", "bin"), { recursive: true });
    writeFileSync(join(app, "Paseo.exe"), "");
    writeFileSync(join(app, "resources", "bin", executable), "", { mode: 0o755 });
    vi.stubEnv("PATH", "");
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);

    expect(await findCli(join(app, "Paseo.exe"))).toBe(join(app, "resources", "bin", executable));
  });

  it("skips a directory with the CLI's name", async () => {
    root = mkdtempSync(join(tmpdir(), "zerosub-reopen-"));
    mkdirSync(join(root, "first", executable), { recursive: true });
    mkdirSync(join(root, "second"));
    const cli = join(root, "second", executable);
    writeFileSync(cli, "", { mode: 0o755 });
    vi.stubEnv("PATH", [join(root, "first"), join(root, "second")].join(delimiter));
    expect(await findCli(join(root, "Paseo.exe"))).toBe(cli);
  });

  it("finds a replacement after a previously discovered CLI moves", async () => {
    root = mkdtempSync(join(tmpdir(), "zerosub-reopen-"));
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const original = join(first, executable);
    const replacement = join(second, executable);
    writeFileSync(original, "", { mode: 0o755 });
    writeFileSync(replacement, "", { mode: 0o755 });
    vi.stubEnv("PATH", [first, second].join(delimiter));
    vi.useFakeTimers({ toFake: ["Date"] });
    const reopener = new Reopener();
    expect(await reopener.locate()).toBe(original);
    rmSync(original);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await reopener.locate()).toBe(replacement);
  });
});

describe("reopening through the host", () => {
  /**
   * A reopener that finds no paseo CLI, so the real one never runs. Emptying PATH and HOME isn't
   * enough: on a Mac with Paseo installed, the CLI is also looked for in /Applications/Paseo.app.
   * `looked` counts the lookups.
   */
  function withoutCli(): { reopener: Reopener; looked: () => number } {
    let count = 0;
    const reopener = new Reopener();
    reopener.locate = async () => {
      count++;
      return null;
    };
    return { reopener, looked: () => count };
  }

  it("uses the host's reload when it has one, without looking for the CLI", async () => {
    const { reopener, looked } = withoutCli();
    const reloaded: string[] = [];
    const host = {
      agents: {
        ref: (id: string) => ({
          id,
          reload: async function (this: { id: string }) {
            reloaded.push(this.id);
          },
        }),
      },
    };
    expect(await reopener.reopen("a", host)).toEqual({ ok: true });
    expect(reloaded).toEqual(["a"]);
    expect(looked()).toBe(0);
  });

  it("reports the host's error, and says when it gave up waiting", async () => {
    const failing = (message: string) => ({
      agents: { ref: () => ({ reload: async () => Promise.reject(new Error(message)) }) },
    });
    expect(await new Reopener().reopen("a", failing("Agent a is not loaded"))).toEqual({
      ok: false,
      error: "Agent a is not loaded",
      timedOut: false,
    });
    expect(await new Reopener().reopen("a", failing("Timeout waiting for message (60000ms)"))).toMatchObject({
      ok: false,
      timedOut: true,
    });
    // Newer Paseo versions word their client's timeout this way (#128).
    expect(
      await new Reopener().reopen("a", failing("No response to refresh_agent_request after 60000ms")),
    ).toMatchObject({ ok: false, timedOut: true });
    // The daemon timing out on its own work is an answer: the reload failed without reopening the session.
    const refused =
      "Timed out closing previous session during refresh requestType=refresh_agent_request code=agent_refresh_failed";
    expect(await new Reopener().reopen("a", failing(refused))).toEqual({ ok: false, error: refused, timedOut: false });
  });

  it("falls back to the CLI on a host without its own reload", async () => {
    const { reopener, looked } = withoutCli();
    const result = await reopener.reopen("a", { agents: { ref: () => ({ refresh: async () => null }) } });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/command-line tool was not found/) });
    expect(looked()).toBe(1);
  });

  it("tells a host that can reload from one that can't", () => {
    expect(hostCanReload({ agents: { ref: () => ({ reload: async () => null }) } })).toBe(true);
    expect(hostCanReload({ agents: { ref: () => ({}) } })).toBe(false);
    expect(
      hostCanReload({
        agents: {
          ref: () => {
            throw new Error("bad id");
          },
        },
      }),
    ).toBe(false);
    expect(hostCanReload(null)).toBe(false);
    expect(hostReload(undefined, "a")).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("reading how a reload ended", () => {
  let root: string | null = null;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
    root = null;
  });

  /** A Reopener whose CLI is a script printing `stderr` and exiting 1; never the real CLI. */
  async function failingCli(stderr: string): Promise<Reopener> {
    root = mkdtempSync(join(tmpdir(), "zerosub-reopen-"));
    mkdirSync(join(root, "bin"));
    const script = join(root, "bin", "paseo");
    writeFileSync(script, `#!/bin/sh\necho '${stderr}' >&2\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("PATH", join(root, "bin"));
    vi.stubEnv("PASEO_HOME", root);
    const reopener = new Reopener();
    expect(await reopener.locate()).toBe(script);
    return reopener;
  }

  it("takes the CLI giving up on the daemon's answer for a reload that may still finish", async () => {
    const reopener = await failingCli("Failed to reload agent: Timeout waiting for message (60000ms)");
    expect(await reopener.reopen("agent-1")).toEqual({
      ok: false,
      error: "Failed to reload agent: Timeout waiting for message (60000ms)",
      timedOut: true,
    });
  });

  it("takes a newer CLI's word for giving up on the daemon's answer the same way", async () => {
    // As `paseo agent reload --json` reports it, which leaves the reload to finish in the daemon (#128).
    const reopener = await failingCli('    "message": "No response to refresh_agent_request after 60000ms"');
    expect(await reopener.reopen("agent-1")).toMatchObject({ ok: false, timedOut: true });
  });

  it("drops account emails and home usernames a CLI failure can echo", async () => {
    const reopener = await failingCli("Failed to reload agent: no account for ada@example.com at /Users/ada/.claude/x");
    expect(await reopener.reopen("agent-1")).toEqual({
      ok: false,
      error: "Failed to reload agent: no account for ••• at ~/.claude/x",
      timedOut: false,
    });
  });

  it("takes any other failure for a reload that didn't happen", async () => {
    const reopener = await failingCli("Failed to reload agent: Agent not found");
    expect(await reopener.reopen("agent-1")).toEqual({
      ok: false,
      error: "Failed to reload agent: Agent not found",
      timedOut: false,
    });
  });

  it("refuses an agent id that would be parsed as a CLI flag", async () => {
    const reopener = await failingCli("must not run");
    expect(await reopener.reopen("--home=/tmp/elsewhere")).toEqual({
      ok: false,
      error: "Agent --home=/tmp/elsewhere is not loaded",
      timedOut: false,
    });
  });
});
