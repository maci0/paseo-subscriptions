import { describe, expect, it } from "vitest";
import { missingAdapter } from "./adapter";
import type { TurnEvent } from "./adapter";

const turn = (outcome: TurnEvent["outcome"]): TurnEvent => ({ outcome, timeline: [] });

describe("missingAdapter", () => {
  it("is unavailable and not portable, so nothing is routed or handed off onto it", async () => {
    const adapter = missingAdapter("grok");
    expect(adapter.portable).toBe(false);
    expect(await adapter.available()).toEqual({ ok: false, detail: null });
    expect(
      adapter.detectLimit(turn({ kind: "error", error: new Error("usage limit"), agentId: "a" } as never)),
    ).toBeNull();
    expect(
      adapter.detectSignOut(turn({ kind: "error", error: new Error("signed out"), agentId: "a" } as never)),
    ).toBeNull();
    await expect(adapter.usage("home", undefined)).rejects.toThrow(/isn't set up here/);
    await expect(adapter.identity("home")).rejects.toThrow(/isn't set up here/);
  });
});
