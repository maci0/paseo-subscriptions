import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OTHER_PROVIDER_ENV } from "../storage/account-files";
import { acpCommand, FamilyResolver, familiesFromConfig, probeUnifiedBinaries, setUnifiedBinary } from "./families";

/** A derived provider as the Workspace Sandbox plugin writes it into Paseo's config. */
const sandboxed = (base: string) => ({
  extends: base,
  command: ["/home/me/.paseo/plugin-data/workspace-sandbox/bin/sandbox-run", "agent", base],
});

it("leaves a Claude entry that uses another Claude provider as configured", () => {
  for (const key of OTHER_PROVIDER_ENV.filter((name) => name.startsWith("CLAUDE_CODE_USE_")))
    expect(familiesFromConfig({ other: { extends: "claude", env: { [key]: "1" } } }).other, key).toBeUndefined();
});

describe("familiesFromConfig and sandboxed providers", () => {
  it("doesn't route a provider whose command runs inside a sandbox", () => {
    // An account's home is a host folder the sandbox can't see, so routing one signs the agent out.
    const families = familiesFromConfig({ "claude-sandbox": sandboxed("claude"), "codex-sandbox": sandboxed("codex") });
    expect(families["claude-sandbox"]).toBeUndefined();
    expect(families["codex-sandbox"]).toBeUndefined();
    expect(families.claude).toBe("claude");
    expect(families.codex).toBe("codex");
  });

  it("keeps routing custom providers that run the CLI on the host", () => {
    const families = familiesFromConfig({
      "claude-work": { extends: "claude" },
      "claude-wrapped": { extends: "claude", command: ["/usr/local/bin/my-claude-wrapper"] },
      "codex-sandbox": { extends: "codex" },
    });
    expect(families["claude-work"]).toBe("claude");
    expect(families["claude-wrapped"]).toBe("claude");
    expect(families["codex-sandbox"]).toBe("codex");
  });

  it("ignores a command that isn't a list of strings", () => {
    const families = familiesFromConfig({ "claude-odd": { extends: "claude", command: "sandbox-run" } });
    expect(families["claude-odd"]).toBe("claude");
  });

  it("uses the inherited command unless the profile supplies its own", () => {
    const families = familiesFromConfig({
      claude: { command: sandboxed("claude").command },
      inherited: { extends: "claude" },
      host: { extends: "claude", command: ["claude"] },
    });
    expect(families).toEqual(expect.objectContaining({ host: "claude" }));
    expect(families).not.toHaveProperty("claude");
    expect(families).not.toHaveProperty("inherited");
  });

  it("excludes profiles which inherit their own endpoint or credentials until they explicitly clear the setting", () => {
    const families = familiesFromConfig({
      claude: { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/srv/login", OTHER: "1" } },
      codex: { env: { OPENAI_BASE_URL: "https://relay.example.test" } },
      "claude-inherited": { extends: "claude" },
      "codex-inherited": { extends: "codex", env: { OTHER: "2" } },
      "codex-cleared": { extends: "codex", env: { OPENAI_BASE_URL: "" } },
    });
    expect(families).toEqual(expect.objectContaining({ "codex-cleared": "codex" }));
    expect(families).not.toHaveProperty("claude");
    expect(families).not.toHaveProperty("claude-inherited");
    expect(families).not.toHaveProperty("codex-inherited");
  });

  it("leaves disabled providers alone even when they use a supported harness", () => {
    const families = familiesFromConfig({
      pi: { enabled: false },
      off: { extends: "codex", enabled: false },
      on: { extends: "pi" },
    });
    expect(families).toEqual(expect.objectContaining({ on: "pi" }));
    expect(families).not.toHaveProperty("pi");
    expect(families).not.toHaveProperty("off");
  });

  it("leaves a profile's own home or credential store alone", () => {
    setUnifiedBinary("cursor-agent");
    const cursor = { extends: "acp", command: ["cursor-agent", "acp"] };
    const grok = { extends: "acp", command: ["grok", "agent", "stdio"] };
    const families = familiesFromConfig({
      pi: { env: { PI_CODING_AGENT_DIR: "/own/pi" } },
      codex: { env: { HOME: "/own/codex" } },
      "pi-inherited": { extends: "pi" },
      "codex-inherited": { extends: "codex" },
      "cursor-home": { ...cursor, env: { HOME: "/own/cursor" } },
      "cursor-memory": { ...cursor, env: { AGENT_CLI_CREDENTIAL_STORE: "memory" } },
      "cursor-file": { ...cursor, env: { AGENT_CLI_CREDENTIAL_STORE: "file" } },
      "grok-home": { ...grok, env: { USERPROFILE: "/own/grok" } },
    });
    setUnifiedBinary(null);
    expect(families).toHaveProperty("cursor-file", "grok");
    for (const id of ["pi-inherited", "codex-inherited", "cursor-home", "cursor-memory", "grok-home"])
      expect(families).not.toHaveProperty(id);
  });

  it("recognizes an ACP provider whose ID is also an Object prototype property", () => {
    expect(familiesFromConfig({}).constructor).toBeUndefined();
    const families = familiesFromConfig({ constructor: { extends: "acp", command: ["grok", "agent", "stdio"] } });
    expect(families.constructor).toBe("grok");
  });
});

it("shares a provider config read and preserves its routing exclusions if a refresh fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        config: { providers: { claude: { env: { ANTHROPIC_API_KEY: "key" } }, work: { extends: "codex" } } },
      })
      .mockRejectedValueOnce(new Error("unavailable"));
    const paseo = { config: { get } } as unknown as Parameters<FamilyResolver["resolve"]>[0];
    const resolver = new FamilyResolver();
    const [first, concurrent] = await Promise.all([resolver.resolve(paseo), resolver.resolve(paseo)]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(first.claude).toBeUndefined();
    expect(first.work).toBe("codex");
    expect(concurrent).toEqual(first);
    vi.setSystemTime(Date.now() + 30_000);
    expect(await resolver.resolve(paseo)).toEqual(first);
    expect(get).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});

describe("Cursor's agent as Grok Build's unified binary", () => {
  const cursor = { extends: "acp", command: ["/opt/bin/cursor-agent", "acp"] };
  let dir: string | null = null;
  afterEach(async () => {
    setUnifiedBinary(null);
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("routes `cursor-agent acp` as Grok only once its binary reports [unified]", () => {
    expect(familiesFromConfig({ cursor }).cursor).toBeUndefined();
    setUnifiedBinary("/opt/bin/cursor-agent", false);
    expect(familiesFromConfig({ cursor }).cursor).toBeUndefined();
    setUnifiedBinary("/opt/bin/cursor-agent");
    expect(familiesFromConfig({ cursor }).cursor).toBe("grok");
    expect(acpCommand("grok", cursor)).toBe("/opt/bin/cursor-agent");
  });

  it("routes the unified `agent` and `grok` aliases with `acp`, but not one with its own key or endpoint", () => {
    for (const binary of ["agent", "grok", "cursor-agent"]) setUnifiedBinary(binary);
    const families = familiesFromConfig({
      plain: { extends: "acp", command: ["agent", "acp"] },
      grokAcp: { extends: "acp", command: ["grok", "acp"] },
      keyed: { extends: "acp", command: ["cursor-agent", "--api-key=k", "acp"] },
      endpoint: { extends: "acp", command: ["cursor-agent", "-e", "https://example.test", "acp"] },
      envKey: { extends: "acp", command: ["cursor-agent", "acp"], env: { CURSOR_API_KEY: "synthetic" } },
      memory: { extends: "acp", command: ["cursor-agent", "acp"], env: { AGENT_CLI_CREDENTIAL_STORE: "memory" } },
      other: { extends: "acp", command: ["hermes", "acp"] },
    });
    expect(families).toMatchObject({ plain: "grok", grokAcp: "grok" });
    for (const id of ["keyed", "endpoint", "envKey", "memory", "other"]) expect(families[id]).toBeUndefined();
  });

  it("probes `--version` and counts only a `grok … [unified]` answer", async () => {
    dir = await mkdtemp(join(tmpdir(), "zerosub-unified-"));
    const write = async (name: string, version: string) => {
      const path = join(dir as string, name, "cursor-agent");
      await mkdir(join(dir as string, name));
      await writeFile(path, `#!/bin/sh\necho '${version}'\n`);
      await chmod(path, 0o755);
      return path;
    };
    const unified = await write("u", "grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]");
    const standalone = await write("s", "2026.11.13-abcdef");
    const providers = {
      a: { extends: "acp", command: [unified, "acp"] },
      b: { extends: "acp", command: [standalone, "acp"] },
      c: { extends: "acp", command: [join(dir, "missing", "cursor-agent"), "acp"] },
    };
    await probeUnifiedBinaries(providers);
    expect(familiesFromConfig(providers)).toEqual(expect.objectContaining({ a: "grok" }));
    expect(familiesFromConfig(providers).b).toBeUndefined();
    expect(familiesFromConfig(providers).c).toBeUndefined();
  });
});
