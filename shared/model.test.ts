import { describe, expect, it } from "vitest";
import { AgentRouteSchema, MODEL_FALLBACK_FAMILIES, ModelFallbackFamilySchema, StateViewSchema } from "./model";
import { preferences } from "./preferences";
import { updateBedrockAccount } from "./rpc";
import { sampleState } from "./sample-payloads.test-support";

const route = (selectionReason?: string) => ({
  agentId: "agent-1",
  family: "claude" as const,
  accountId: "claude-main",
  pinned: false,
  pendingAccountId: null,
  movable: true,
  ...(selectionReason ? { selectionReason } : {}),
});

describe("selectionReason", () => {
  it("accepts every value the stored binding can hold, including headroom the service omits on the wire", () => {
    for (const reason of ["weekly_reset", "weekly_room", "headroom"] as const) {
      expect(AgentRouteSchema.parse(route(reason)).selectionReason).toBe(reason);
      expect(
        preferences.schema.parse({ modelFallback: { provider: "codex", from: "a", to: "b" } }).modelFallback,
      ).toEqual({ provider: "codex", from: "a", to: "b" });
    }
    expect(AgentRouteSchema.parse(route()).selectionReason).toBeUndefined();
    expect(() => AgentRouteSchema.parse(route("unknown"))).toThrow();
  });

  it("keeps the sample state parseable through the wire schema", () => {
    expect(StateViewSchema.parse(sampleState)).toEqual(sampleState);
  });
});

describe("model fallback families", () => {
  it("is the single source for the preference and the settings picker", () => {
    expect(ModelFallbackFamilySchema.options).toEqual([...MODEL_FALLBACK_FAMILIES]);
    for (const provider of MODEL_FALLBACK_FAMILIES) {
      expect(
        preferences.schema.parse({ modelFallback: { provider, from: "a", to: "b" } }).modelFallback?.provider,
      ).toBe(provider);
    }
    expect(preferences.schema.safeParse({ modelFallback: { provider: "pi", from: "a", to: "b" } }).success).toBe(false);
    expect(preferences.schema.safeParse({ modelFallback: { provider: "grok", from: "a", to: "b" } }).success).toBe(
      false,
    );
  });
});

it("refuses an undeclared Bedrock model field instead of clearing every override", () => {
  const input = (models: Record<string, string>) =>
    updateBedrockAccount.input.safeParse({ accountId: "claude-1", region: "us-east-1", source: "host", models });
  expect(input({ sonnet: "example-model" }).error).toBeUndefined();
  expect(input({ sonet: "example-model" }).success).toBe(false);
});

it("bounds every ID in an RPC input", async () => {
  const [rpc, planning] = await Promise.all([import("./rpc"), import("./planning")]);
  const ids = ["accountId", "agentId", "loginId", "unavailable"];
  const inputs = Object.values({ ...rpc, ...planning }).flatMap((entry) =>
    typeof entry === "object" && "input" in entry && "shape" in entry.input ? [entry] : [],
  );
  const checked = inputs.flatMap(({ name, input }) =>
    Object.entries(input.shape as Record<string, { safeParse(value: unknown): { success: boolean } }>)
      .filter(([key]) => ids.includes(key))
      .map(([key, schema]) => ({
        field: `${name} ${key}`,
        takes: [256, 257].map((length) => schema.safeParse("x".repeat(length)).success),
      })),
  );
  expect(checked.length).toBeGreaterThan(20);
  expect(checked.filter(({ takes }) => !takes[0] || takes[1])).toEqual([]);
});
