import { describe, expect, it } from "vitest";
import { usedPercent } from "../../shared/text";
import { buildTranscript, continuationPrompt } from "../routing/handoff";
import type { AgentTimelineItem } from "./adapter";
import { parseExtraUsage, parseUsage } from "./claude";
import { parseCredits, parseRateLimits } from "./codex";

describe("Claude usage", () => {
  it("reads the subscription windows and model-scoped weekly limits", () => {
    const windows = parseUsage({
      five_hour: { utilization: 49, resets_at: "2026-09-23T08:00:00.599646+00:00" },
      seven_day: { utilization: 74, resets_at: "2026-09-25T10:00:00.599667+00:00" },
      seven_day_opus: null,
      limits: [
        {
          kind: "weekly_scoped",
          percent: 21,
          resets_at: "2026-09-25T10:00:00Z",
          scope: { model: { display_name: "Fable" } },
        },
      ],
    });
    expect(windows).toEqual([
      { id: "five_hour", label: "5-hour", usedPercent: 49, resetsAt: "2026-09-23T08:00:00.599Z" },
      { id: "seven_day", label: "Weekly", usedPercent: 74, resetsAt: "2026-09-25T10:00:00.599Z" },
      { id: "weekly_fable", label: "Weekly · Fable", usedPercent: 21, resetsAt: "2026-09-25T10:00:00.000Z" },
    ]);
  });

  it("tolerates missing or malformed data", () => {
    expect(parseUsage(null)).toEqual([]);
    expect(parseUsage({ five_hour: { utilization: null } })).toEqual([]);
  });

  it("takes a percent above 100 as full and an unusable one as unknown", () => {
    expect(usedPercent(42.5)).toBe(42.5);
    expect(usedPercent(100)).toBe(100);
    expect(usedPercent(150)).toBe(100);
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -5, "42", null, undefined])
      expect(usedPercent(value), String(value)).toBeNull();
  });

  it("ignores a fractional window duration instead of labelling it and missing the pace windows", () => {
    expect(parseRateLimits({ primary: { usedPercent: 42, windowDurationMins: 90.5, resetsAt: 1790150000 } })).toEqual([
      {
        id: "primary",
        label: "Usage",
        usedPercent: 42,
        resetsAt: new Date(1790150000 * 1000).toISOString(),
        minutes: null,
      },
    ]);
  });

  it("reads windows used past their limit as full and drops negative ones, keeping the rest", () => {
    expect(
      parseUsage({
        five_hour: { utilization: -5, resets_at: "2026-09-23T08:00:00.599646+00:00" },
        seven_day: { utilization: 250, resets_at: "2026-09-25T10:00:00.599667+00:00" },
        limits: [
          {
            kind: "weekly_scoped",
            percent: 120,
            resets_at: "2026-09-25T10:00:00Z",
            scope: { model: { display_name: "Fable" } },
          },
          {
            kind: "weekly_scoped",
            percent: -1,
            resets_at: "2026-09-25T10:00:00Z",
            scope: { model: { display_name: "Opus" } },
          },
        ],
      }),
    ).toEqual([
      { id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: "2026-09-25T10:00:00.599Z" },
      { id: "weekly_fable", label: "Weekly · Fable", usedPercent: 100, resetsAt: "2026-09-25T10:00:00.000Z" },
    ]);
    expect(
      parseUsage({
        five_hour: { utilization: -5, resets_at: "2026-09-23T08:00:00.599646+00:00" },
        seven_day: { utilization: 74, resets_at: "2026-09-25T10:00:00.599667+00:00" },
      }),
    ).toEqual([{ id: "seven_day", label: "Weekly", usedPercent: 74, resetsAt: "2026-09-25T10:00:00.599Z" }]);
  });
});

describe("Claude extra usage", () => {
  it("reads whether extra usage is on, and its spend and cap when the response has them", () => {
    expect(
      parseExtraUsage({
        is_enabled: true,
        monthly_limit: 5000,
        used_credits: 1234,
        utilization: 24.7,
        currency: "USD",
      }),
    ).toEqual({ enabled: true, spend: 1234, limit: 5000, currency: "USD" });
    // The amounts may be missing, e.g. from the fallback read without spend.
    expect(parseExtraUsage({ is_enabled: false, monthly_limit: null, used_credits: null })).toEqual({
      enabled: false,
      spend: null,
      limit: null,
      currency: null,
    });
  });

  it("says nothing when the block is missing or unreadable", () => {
    expect(parseExtraUsage(undefined)).toBeNull();
    expect(parseExtraUsage({ used_credits: 12 })).toBeNull();
    expect(parseExtraUsage("on")).toBeNull();
  });
});

describe("Codex rate limits", () => {
  it("keeps a reading when Codex returns an out-of-range reset time", () => {
    expect(
      parseRateLimits({
        primary: { usedPercent: 12, resetsAt: 9e12 },
        secondary: { usedPercent: Infinity },
      }),
    ).toEqual([{ id: "primary", label: "Usage", usedPercent: 12, resetsAt: null, minutes: null }]);
  });

  it("labels windows by their length, keeps the length and converts reset times", () => {
    expect(
      parseRateLimits({
        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1790150000 },
        secondary: { usedPercent: 84, windowDurationMins: 10080, resetsAt: 1790500000 },
      }),
    ).toEqual([
      {
        id: "primary",
        label: "5-hour",
        usedPercent: 42,
        resetsAt: new Date(1790150000 * 1000).toISOString(),
        minutes: 300,
      },
      {
        id: "secondary",
        label: "Weekly",
        usedPercent: 84,
        resetsAt: new Date(1790500000 * 1000).toISOString(),
        minutes: 10080,
      },
    ]);
    expect(
      parseRateLimits({ primary: null, secondary: { usedPercent: 5, windowDurationMins: null, resetsAt: null } }),
    ).toEqual([{ id: "secondary", label: "Usage", usedPercent: 5, resetsAt: null, minutes: null }]);
  });

  it("reads millisecond epochs without scaling them to a far-future year, and drops implausible dates", () => {
    expect(
      parseRateLimits({
        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1790150000000 },
        secondary: { usedPercent: 84, windowDurationMins: 10080, resetsAt: 1790500000 },
      }),
    ).toEqual([
      {
        id: "primary",
        label: "5-hour",
        usedPercent: 42,
        resetsAt: new Date(1790150000 * 1000).toISOString(),
        minutes: 300,
      },
      {
        id: "secondary",
        label: "Weekly",
        usedPercent: 84,
        resetsAt: new Date(1790500000 * 1000).toISOString(),
        minutes: 10080,
      },
    ]);
    // Seconds-scaled input that lands before 2000 is not a plausible reset either.
    expect(parseRateLimits({ primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1000 } })).toEqual([
      { id: "primary", label: "5-hour", usedPercent: 1, resetsAt: null, minutes: 300 },
    ]);
  });

  it("reads a window used past its limit as full and drops a negative one", () => {
    expect(
      parseRateLimits({
        primary: { usedPercent: -5, windowDurationMins: 300, resetsAt: 1790150000 },
        secondary: { usedPercent: 250, windowDurationMins: 10080, resetsAt: 1790500000 },
      }),
    ).toMatchObject([{ id: "secondary", usedPercent: 100 }]);
    expect(
      parseRateLimits({
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1790150000 },
        secondary: { usedPercent: -5, windowDurationMins: 10080, resetsAt: 1790500000 },
      }),
    ).toEqual([
      {
        id: "primary",
        label: "5-hour",
        usedPercent: 12,
        resetsAt: new Date(1790150000 * 1000).toISOString(),
        minutes: 300,
      },
    ]);
  });
});

describe("Codex credits", () => {
  it("reads the balance the plan falls back on", () => {
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "57714.9310050000" } })).toEqual({
      balance: 57714.931005,
      unlimited: false,
    });
    expect(parseCredits({ credits: { hasCredits: true, unlimited: true, balance: null } })).toEqual({
      balance: null,
      unlimited: true,
    });
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "0.25" } })).toEqual({
      balance: 0.25,
      unlimited: false,
    });
  });

  it("has none to offer when there are none, they're used up, or the spend cap is reached", () => {
    expect(parseCredits({ credits: { hasCredits: false, unlimited: false, balance: "0" } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "0.0000000000" } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "-12.5" } })).toBeNull();
    // An unparseable or missing balance on a finite plan must not read as cover for a full window.
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "n/a" } })).toBeNull();
    // Number would read these as 16/1000/12.5; a credit balance is plain decimal only.
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "0x10" } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "1e3" } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: " 12.5 " } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: null } })).toBeNull();
    // An infinite balance is no more a finite cover than a missing one: it must not read as credits left.
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: "1e999" } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false, balance: Infinity } })).toBeNull();
    expect(parseCredits({ credits: { hasCredits: true, unlimited: false } })).toBeNull();
    expect(parseCredits({ credits: null })).toBeNull();
    expect(
      parseCredits({ spendControlReached: true, credits: { hasCredits: true, unlimited: false, balance: "10" } }),
    ).toBeNull();
    expect(parseCredits(null)).toBeNull();
  });
});

describe("hand-off transcript", () => {
  const timeline: AgentTimelineItem[] = [
    { type: "user_message", text: "Add dark mode to the settings page." },
    { type: "reasoning", text: "private chain of thought" },
    { type: "assistant_message", text: "I'll start with the theme tokens." },
    {
      type: "tool_call",
      callId: "1",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "bun run test", exitCode: 1 },
    } as AgentTimelineItem,
    {
      type: "tool_call",
      callId: "2",
      name: "edit",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: "src/theme.ts" },
    } as AgentTimelineItem,
    {
      type: "todo",
      items: [
        { text: "Theme tokens", completed: true },
        { text: "Toggle UI", completed: false },
      ],
    },
  ];

  it("keeps the conversation and actions, drops reasoning", () => {
    const transcript = buildTranscript(timeline);
    expect(transcript).toContain("User: Add dark mode to the settings page.");
    expect(transcript).toContain("Assistant: I'll start with the theme tokens.");
    expect(transcript).toContain("[ran `bun run test` → exit 1]");
    expect(transcript).toContain("[edited src/theme.ts]");
    expect(transcript).toContain("- [x] Theme tokens\n- [ ] Toggle UI");
    expect(transcript).not.toContain("chain of thought");
  });

  it("keeps the original request when trimming a long history", () => {
    const long: AgentTimelineItem[] = [
      { type: "user_message", text: "The original task." },
      ...Array.from(
        { length: 200 },
        (_, index): AgentTimelineItem => ({ type: "assistant_message", text: `step ${index} ${"x".repeat(200)}` }),
      ),
    ];
    const transcript = buildTranscript(long, 5_000);
    // The sole user message is the latest instruction, so it follows progress.
    expect(transcript.endsWith("User (original request and latest instruction): The original task.")).toBe(true);
    expect(transcript).toContain("[… earlier conversation omitted …]");
    expect(transcript).toContain("step 199");
    expect(transcript.length).toBeLessThan(5_500);
  });

  it("explains why the work moved", () => {
    const prompt = continuationPrompt("User: hi", "its ChatGPT account (work) reached its usage limit");
    expect(prompt).toContain("stopped because its ChatGPT account (work) reached its usage limit");
    expect(prompt).toContain("<previous-session>\nUser: hi\n</previous-session>");
  });
});
