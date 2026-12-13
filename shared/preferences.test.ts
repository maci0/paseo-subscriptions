import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_CONTINUE_PROMPT, DEFAULT_PREFERENCES, preferences } from "./preferences";

// The preferences 1.2.1 and 1.2.2 shipped, before "Move open agents when the default changes".
const shipped = z.object({
  autoSwitch: z.boolean().default(true),
  autoContinue: z.boolean().default(true),
  continuePrompt: z.string().trim().min(1).max(500).default(DEFAULT_CONTINUE_PROMPT),
  balanceNewAgents: z.boolean().default(false),
  autoRedeem: z.boolean().default(false),
  forkOtherProvider: z.boolean().default(false),
  showComposerPill: z.boolean().default(true),
});

describe("preferences", () => {
  it("keeps moving open agents to a new default for preferences saved before the switch existed", () => {
    const saved = shipped.parse({ autoSwitch: false });
    expect(preferences.schema.parse(saved)).toMatchObject({ autoSwitch: false, moveAgentsOnDefaultChange: true });
    expect(preferences.schema.parse({}).moveAgentsOnDefaultChange).toBe(true);
  });

  it("doesn't spend ChatGPT credits for preferences saved before that switch existed", () => {
    const saved = preferences.schema.parse({ autoSwitch: false, moveAgentsOnDefaultChange: false });
    expect(saved.useCredits).toBe(false);
    expect(preferences.schema.parse(shipped.parse({})).useCredits).toBe(false);
  });

  it("forks a stopped Claude chat to ChatGPT unless a destination was picked", () => {
    const saved = preferences.schema.parse({});
    expect(saved.claudeForkDestination).toBe("codex");
    expect(saved.forkOpenCodeModel).toBe("");
    expect(saved.forkOpenCodeThinking).toBe("");
    expect(preferences.schema.parse(shipped.parse({})).claudeForkDestination).toBe("codex");
  });

  it("never falls back to paid API accounts unless that switch is turned on", () => {
    expect(preferences.schema.parse({}).paidApiFallback).toBe(false);
    expect(preferences.schema.parse(shipped.parse({ autoSwitch: true })).paidApiFallback).toBe(false);
  });

  it("derives the pre-settings defaults from the schema", () => {
    expect(DEFAULT_PREFERENCES).toEqual(preferences.schema.parse({}));
  });

  it("rejects a misspelled saved key instead of silently ignoring it", () => {
    // A typo (autoSwtich) must fail validation so the host surfaces it, not fall back to defaults silently.
    expect(preferences.schema.safeParse({ autoSwtich: false }).success).toBe(false);
    expect(preferences.schema.safeParse({ autoSwitch: false }).success).toBe(true);
  });
  it("can still be read by 1.2.2 after a downgrade", () => {
    const saved = preferences.schema.parse({ autoSwitch: false, moveAgentsOnDefaultChange: false });
    expect(saved.codexSameConversation).toBe(false);
    expect(shipped.safeParse(saved)).toMatchObject({ success: true, data: { autoSwitch: false } });
    // Do not bump the version for a new switch: Paseo rejects newer saved versions.
    expect(preferences.version).toBe(1);
  });
});

describe("preferences text boundaries", () => {
  it("stores model fallback and the follow-up prompt in NFC, so NFD and NFC spellings are one value", () => {
    const saved = preferences.schema.parse({
      modelFallback: { provider: "claude", from: "cafe\u0301-5", to: "caf\u00e9-6" },
      continuePrompt: "cafe\u0301",
    });
    expect(saved.modelFallback?.from).toBe("caf\u00e9-5");
    expect(saved.modelFallback?.to).toBe("caf\u00e9-6");
    expect(saved.continuePrompt).toBe("caf\u00e9");
  });

  it("counts the prompt limit on the NFC text: 300 NFD e-acutes fit the 500 limit, 501 NFC do not", () => {
    expect(preferences.schema.safeParse({ continuePrompt: "e\u0301".repeat(300) }).success).toBe(true);
    expect(preferences.schema.safeParse({ continuePrompt: "\u00e9".repeat(501) }).success).toBe(false);
  });

  it("refuses a follow-up prompt carrying a lone surrogate, which JSON/UTF-8 cannot carry", () => {
    expect(preferences.schema.safeParse({ continuePrompt: "a\ud800b" }).success).toBe(false);
    expect(
      preferences.schema.safeParse({
        modelFallback: { provider: "claude", from: "a\ud800b", to: "sonnet" },
      }).success,
    ).toBe(false);
  });

  it("stores the OpenCode fork model/thinking in NFC for catalog-id equality", () => {
    const saved = preferences.schema.parse({ forkOpenCodeModel: "opencode/cafe\u0301", forkOpenCodeThinking: "high" });
    expect(saved.forkOpenCodeModel).toBe("opencode/caf\u00e9");
  });

  it("rejects a model fallback that can never apply instead of saving a dead rule", () => {
    // modelOnCreate treats from===to and to==="default" as never-applies; the schema must not accept them.
    expect(
      preferences.schema.safeParse({ modelFallback: { provider: "claude", from: "opus", to: "opus" } }).success,
    ).toBe(false);
    expect(
      preferences.schema.safeParse({ modelFallback: { provider: "claude", from: "opus", to: "default" } }).success,
    ).toBe(false);
    expect(
      preferences.schema.safeParse({ modelFallback: { provider: "claude", from: "opus", to: "sonnet" } }).success,
    ).toBe(true);
  });

  it("bounds the OpenCode fork model/thinking like other catalog ids", () => {
    expect(preferences.schema.safeParse({ forkOpenCodeModel: "x".repeat(201) }).success).toBe(false);
    expect(preferences.schema.safeParse({ forkOpenCodeThinking: "x".repeat(201) }).success).toBe(false);
    expect(preferences.schema.safeParse({ forkOpenCodeModel: "x".repeat(200) }).success).toBe(true);
  });
});
