import { describe, expect, it, vi } from "vitest";
import { familiesFromConfig, FamilyResolver } from "./families";

/** A derived provider as the Workspace Sandbox plugin writes it into Paseo's config. */
const sandboxed = (base: string) => ({
  extends: base,
  command: ["/home/me/.paseo/plugin-data/workspace-sandbox/bin/sandbox-run", "agent", base],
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
