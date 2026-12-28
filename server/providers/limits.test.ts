import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "./adapter";
import {
  detectClaudeLimit,
  detectClaudeSignOut,
  detectCodexLimit,
  detectCodexSignOut,
  detectOpenAiKeyRefusal,
  lastTurn,
  parseClaudeReset,
  parseCodexReset,
  turnRows,
} from "./limits";

const completed = { kind: "completed" } as const;
const failed = (message: string) => ({ kind: "failed", error: { message } }) as const;

function turn(...texts: string[]): AgentTimelineItem[] {
  return [
    { type: "user_message", text: "fix the bug" },
    ...texts.map((text): AgentTimelineItem => ({ type: "assistant_message", text })),
  ];
}

// 2026-09-23 10:00 in Asia/Kolkata (UTC+5:30).
const NOW = new Date("2026-09-23T04:30:00Z");

describe("detectClaudeLimit", () => {
  it("recognises a session limit in a completed turn", () => {
    const hit = detectClaudeLimit(
      {
        outcome: completed,
        timeline: turn("Working on it.", "You've hit your session limit · resets 3pm (Asia/Kolkata)"),
      },
      NOW,
    );
    expect(hit?.message).toBe("You've hit your session limit · resets 3pm (Asia/Kolkata)");
    expect(hit?.resetsAt).toBe("2026-09-23T09:30:00.000Z");
  });

  it("recognises the 5-hour limit, as Claude Code 2.1.312 and later call the session limit", () => {
    for (const apostrophe of ["'", "’"]) {
      const notice = `You${apostrophe}ve hit your 5-hour limit · resets 7pm (America/Sao_Paulo)`;
      const hit = detectClaudeLimit({ outcome: completed, timeline: turn("Working on it.", notice) }, NOW);
      // 7pm in São Paulo (UTC-3), whatever the daemon's own zone.
      expect(hit).toEqual({ message: notice, kind: "window", resetsAt: "2026-09-23T22:00:00.000Z", scope: null });
    }
    const saved = detectClaudeLimit(
      {
        outcome: completed,
        timeline: turn("You've hit your 5-hour limit · resets 3pm (Asia/Kolkata) · progress saved"),
      },
      NOW,
    );
    expect(saved).toMatchObject({ kind: "window", resetsAt: "2026-09-23T09:30:00.000Z" });
  });

  it("names the model of a model limit, and no scope for a limit of the account", () => {
    const scopeOf = (notice: string) => detectClaudeLimit({ outcome: completed, timeline: turn(notice) }, NOW)?.scope;
    expect(scopeOf("You've hit your Fable limit · resets 4:30am (UTC)")).toBe("fable");
    expect(scopeOf("You've hit your Opus limit · resets 4:30am (UTC)")).toBe("opus");
    expect(scopeOf("You’ve hit your Sonnet limit")).toBe("sonnet");
    expect(scopeOf("You've reached your Fable limit.")).toBe("fable");
    expect(scopeOf("You've reached your Fable 5.2 limit · resets 3pm (UTC)")).toBe("fable");
    expect(scopeOf("You've reached your Haiku limit")).toBe("haiku");
    for (const notice of [
      "You've hit your 5-hour limit · resets 3pm (UTC)",
      "You've hit your session limit · resets 3pm (UTC)",
      "You've hit your weekly limit · resets Sep 25, 3pm (UTC)",
      "You've hit your limit · resets 3pm (UTC)",
      "You've hit your usage limit",
      "Claude AI usage limit reached|1790150000",
    ]) {
      expect(scopeOf(notice)).toBeNull();
    }
  });

  it("recognises weekly and model limits with a date", () => {
    const hit = detectClaudeLimit(
      { outcome: completed, timeline: turn("You've hit your weekly limit · resets Sep 25, 3pm (America/New_York)") },
      NOW,
    );
    expect(hit?.resetsAt).toBe("2026-09-25T19:00:00.000Z");
    expect(
      detectClaudeLimit({ outcome: completed, timeline: turn("You've hit your Opus limit · resets 4:30am (UTC)") }, NOW)
        ?.resetsAt,
    ).toBe("2026-09-23T04:30:00.000Z");
  });

  it("recognises the legacy epoch form and failed turns", () => {
    const hit = detectClaudeLimit({ outcome: failed("Claude AI usage limit reached|1790150000"), timeline: [] }, NOW);
    expect(hit?.resetsAt).toBe(new Date(1790150000 * 1000).toISOString());
    const system = detectClaudeLimit(
      { outcome: completed, timeline: turn("[System Error] You're out of usage credits · resets 5pm (UTC)") },
      NOW,
    );
    expect(system).not.toBeNull();
  });

  it("ignores warnings, capacity errors and prose about limits", () => {
    const cases = [
      "You've used 85% of your session limit · resets 3pm (Asia/Kolkata)",
      "You've used 92% of your 5-hour limit · resets 7pm (America/Sao_Paulo)",
      "You're close to your usage credit limit",
      "API Error: Server is temporarily limiting requests (not your usage limit) · Retrying",
      "This request would exceed your account's monthly spend limit.",
      "API Error: Request rejected (503) · This request would exceed your account's monthly spend limit.",
      // Fast mode's cooldown: Claude Code continues at standard speed.
      "You've hit your fast limit · resets in 12m",
      `I added a rate limiter. ${"x".repeat(700)}\nYou've hit your session limit is what users will see.`,
    ];
    for (const text of cases) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW)).toBeNull();
    }
  });

  it("reads a limit in an error row that goes on with the CLI's own output", () => {
    const row = `[System Error] You've hit your session limit · resets 3pm (UTC)\n\n${"warning: hook output ".repeat(20)}`;
    expect(detectClaudeLimit(lastTurn(turn(row)), NOW)).toMatchObject({ kind: "window" });
  });

  it("only looks at the latest turn", () => {
    const timeline: AgentTimelineItem[] = [
      ...turn("You've hit your session limit · resets 3pm (Asia/Kolkata)"),
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "Done." },
    ];
    expect(detectClaudeLimit({ outcome: completed, timeline }, NOW)).toBeNull();
  });

  it("stops at an agent_message or scheduled heartbeat prompt when isolating the latest turn", () => {
    const agentTurnPrompt = {
      type: "tool_call",
      callId: "paseo-agent-message:msg-2",
      name: "agent_message",
      status: "completed",
      error: null,
      agentMessage: { event: "message", sender: { id: "lead", title: "Lead" }, text: "continue" },
      detail: { type: "plain_text", text: "continue", icon: "bot" },
    } as AgentTimelineItem;
    const heartbeatTurnPrompt = {
      type: "tool_call",
      callId: "paseo-system:run-2",
      name: "heartbeat",
      status: "completed",
      error: null,
      detail: { type: "plain_text", text: "run check", icon: "sparkles" },
    } as AgentTimelineItem;

    for (const prompt of [agentTurnPrompt, heartbeatTurnPrompt]) {
      const timeline: AgentTimelineItem[] = [
        ...turn("You've hit your session limit · resets 3pm (Asia/Kolkata)"),
        prompt,
        { type: "assistant_message", text: "Done." },
      ];
      expect(detectClaudeLimit({ outcome: completed, timeline }, NOW)).toBeNull();
    }

    // Reopened sessions count turn IDs from 1 again; an intervening agent-prompted turn still separates them.
    const entries = [
      {
        turnId: "1",
        item: {
          type: "assistant_message",
          text: "You've hit your session limit · resets 3pm (Asia/Kolkata)",
        } as AgentTimelineItem,
      },
      { turnId: "2", item: agentTurnPrompt },
      { turnId: "2", item: { type: "assistant_message", text: "Intermediate work." } as AgentTimelineItem },
      { turnId: "1", item: agentTurnPrompt },
      { turnId: "1", item: { type: "assistant_message", text: "New session turn." } as AgentTimelineItem },
    ];
    expect(turnRows(entries, "1")).toEqual([agentTurnPrompt, { type: "assistant_message", text: "New session turn." }]);
  });

  it("recognises every wording Claude Code 2.1.280 uses", () => {
    const windows = [
      "You've hit your limit · resets 3pm (Asia/Kolkata)",
      "You’ve hit your session limit · resets 3pm (Asia/Kolkata) · progress saved",
      "You've hit your Sonnet limit · resets Sep 25, 3pm (UTC)",
    ];
    for (const text of windows) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW)?.kind).toBe("window");
    }
    const budgets = [
      "You've hit your org's monthly spend limit",
      "You've hit your channel's monthly spend limit · contact your admin to increase it",
      "You've hit your channel's monthly usage limit",
      "You've hit your usage credit limit · resets Oct 1, 12am (UTC)",
      "You've hit your team's shared budget",
      "Your org is out of usage · add funds to continue",
      "API Error: Request rejected (429) · This request would exceed your account's monthly spend limit. Please try again later.",
      "Your seat type doesn't include usage credits",
    ];
    for (const text of budgets) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW)?.kind).toBe("budget");
    }
  });

  it("recognises every limit Claude Code 2.1.316 names", () => {
    const windows = [
      "You've hit your 5-hour limit · resets 7pm (America/Sao_Paulo) · progress saved",
      "You've hit your weekly limit · resets Sep 25 at 3pm (UTC)",
      "You've hit your Opus limit · resets Sep 25 at 3pm (UTC)",
      "You've hit your Sonnet limit · resets Sep 25 at 3pm (UTC)",
      "You've hit your Fable limit · resets Sep 25 at 3pm (UTC)",
      "You've hit your limit · resets 7pm (America/Sao_Paulo)",
    ];
    for (const text of windows) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW)?.kind).toBe("window");
    }
    const budgets = [
      // An org on usage-based billing, and the fallback when the API names no window Claude Code knows.
      "You've hit your usage limit · contact your admin to increase it",
      "You've hit your usage limit · resets 7pm (America/Sao_Paulo)",
      "You've hit your individual usage limit · resets Oct 1, 12am (UTC)",
      "You've hit your individual spend limit · ask your admin for a higher limit",
      "You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage?from=cc_cli_limit_message",
      "You've hit your org's monthly usage limit · resets Oct 1, 12am (UTC)",
      "You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage",
      "You've hit your channel's monthly usage limit",
      "You've hit your channel's monthly spend limit",
      "You've hit your team's shared budget · ask your admin to raise it at https://claude.ai/admin-settings/usage",
    ];
    for (const text of budgets) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW)?.kind).toBe("budget");
    }
  });

  it("takes a spend limit reached past a full plan window for that window's limit", () => {
    for (const window of ["weekly", "5-hour", "session"]) {
      const text = `You've hit your monthly spend limit · raise it at clau.de/usage-credits · your ${window} limit resets Sep 25, 3pm (UTC)`;
      const hit = detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW);
      expect(hit).toMatchObject({ kind: "window", scope: null });
      expect(hit?.resetsAt).toMatch(/-09-25T15:00:00\.000Z$/);
    }
  });

  it.each([
    "Fable limit reached · continuing on Fable 5.1 uses usage credits, and the prompt to confirm went unanswered · nothing was sent",
    "Fable 5 limit reached · continuing on Fable 5 uses usage credits, and the prompt to confirm went unanswered · nothing was sent",
    "Fable 5.1 now uses usage credits · the prompt to confirm went unanswered · nothing was sent",
    "Claude stopped here because Fable 5.1 now requires usage credits.",
    "Fable 5 requires usage credits · /model to pick another model",
    "Fable requires usage credits. Switch models to continue.",
    "Fable 5 requires usage credits",
    "You're out of usage credits. Run /usage-credits to keep using Fable 5.2 or /model to switch models.",
    "You've hit your monthly spend limit. Run /usage-credits to raise it and keep using Fable 5.2 or /model to switch models.",
  ])("limits only Fable for: %s", (message) => {
    expect(detectClaudeLimit({ outcome: completed, timeline: turn(message) }, NOW)).toMatchObject({
      kind: "window",
      scope: "fable",
    });
  });

  it.each(["Haiku", "Mythos", "Opus", "Sonnet"])("limits only %s when it needs usage credits", (model) => {
    const message = `${model} 5 requires usage credits · /model to pick another model`;
    expect(detectClaudeLimit({ outcome: failed(message), timeline: [] }, NOW)).toMatchObject({
      kind: "window",
      scope: model.toLowerCase(),
    });
  });

  it.each([
    "API Error: Usage credits ran out before the response was finished.",
    "Usage credits ran out before the response was finished. Add funds to continue.",
  ])("reads credits that ran out during a reply: %s", (message) => {
    expect(detectClaudeLimit({ outcome: failed(message), timeline: [] }, NOW)?.kind).toBe("budget");
  });

  it.each([
    ["spend limit reached · resets Dec 1", "2026-12-01T00:00:00.000Z"],
    ["spend limit reached · resets Dec 1 · Ask in #ai-budget", "2026-12-01T00:00:00.000Z"],
    ["spend limit reached (daily; resets 2026-09-24 00:00 UTC)", "2026-09-24T00:00:00.000Z"],
    ["spend limit reached", null],
    [
      "This request exceeds your group's budget. Ask your organization's admins to raise it, or try again after it resets on November 1 at 00:00 UTC.",
      "2026-11-01T00:00:00.000Z",
    ],
  ])("reads a gateway's own cap: %s", (message, resetsAt) => {
    expect(detectClaudeLimit({ outcome: failed(message), timeline: [] }, NOW)).toMatchObject({
      kind: "budget",
      scope: null,
      resetsAt,
    });
  });

  it("doesn't take a reply that quotes the legacy notice for one", () => {
    const reply =
      "The old CLI printed `Claude AI usage limit reached|1790150000`, so I parse the epoch after the pipe.";
    expect(detectClaudeLimit({ outcome: completed, timeline: turn("Working.", reply) }, NOW)).toBeNull();
  });

  it("does not mistake ordinary replies for limits", () => {
    const replies = [
      "You've hit your GitHub API rate limit. Wait an hour and try again.",
      "You've reached your free tier limit on Vercel. Upgrade to deploy more.",
      "You've hit your session limit is what users will see after this change.",
      "You've hit your 5-hour limit is what users will see after this change.",
      "You've hit your usage limit on the OpenAI API, so the integration tests were skipped.",
      "Spend limit reached. I raised the cap in config/limits.yaml and ran the job again.",
      "Spend limit reached (daily): the alert now fires once a day.",
      "Fable 5.1 requires usage credits. It isn't part of the Pro plan, so pick Opus instead.",
      "Fable 5.2 now uses usage credits. The change landed on July 1st.",
      "Fable on Pro plans requires usage credits.",
    ];
    for (const text of replies) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }, NOW)).toBeNull();
    }
  });

  it("ignores limit wording earlier in a turn than the final replies", () => {
    const timeline = turn("You've hit your session limit · resets 3pm (UTC)", "Retried with a backoff.", "All done.");
    expect(detectClaudeLimit({ outcome: completed, timeline }, NOW)).toBeNull();
  });
});

describe("a turn that failed before it started", () => {
  // A message sent to a closed session: Paseo never starts the turn (no id) or records the message,
  // so the timeline ends with the previous turn plus the failure's error row.
  const closed = failed("Claude session is closed");
  const afterTurn = (...texts: string[]): AgentTimelineItem[] => [
    ...turn(...texts),
    { type: "assistant_message", text: "[System Error] Claude session is closed" },
  ];

  it("doesn't read the previous turn's limit or sign-out again", () => {
    const timeline = afterTurn("You've hit your weekly limit · resets Sep 25 at 3:30pm (Asia/Calcutta)");
    expect(detectClaudeLimit({ outcome: closed, timeline, turnId: null }, NOW)).toBeNull();
    expect(
      detectClaudeSignOut({ outcome: closed, timeline: afterTurn("Not logged in · Please run /login"), turnId: null }),
    ).toBeNull();
    const codex = afterTurn("[System Error] You’ve hit your usage limit. Try again at 3:45 PM.");
    expect(detectCodexLimit({ outcome: failed("stream disconnected"), timeline: codex, turnId: null }, NOW)).toBeNull();
  });

  it("still reads its own failure", () => {
    const hit = detectClaudeLimit(
      { outcome: failed("Claude AI usage limit reached|1790150000"), timeline: afterTurn("Done."), turnId: null },
      NOW,
    );
    expect(hit?.resetsAt).toBe(new Date(1790150000 * 1000).toISOString());
  });
});

describe("detectCodexLimit", () => {
  it("recognises the ChatGPT plan limit with a typographic apostrophe", () => {
    const hit = detectCodexLimit(
      {
        outcome: failed(
          "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:45 PM.",
        ),
        timeline: [],
      },
      new Date(2026, 8, 23, 10, 0),
    );
    expect(hit).not.toBeNull();
    expect(hit?.resetsAt).toBe(new Date(2026, 8, 23, 15, 45).toISOString());
  });

  it("recognises workspace credit exhaustion as a budget limit", () => {
    const hit = detectCodexLimit(
      { outcome: failed("Your workspace is out of credits. Ask your admin."), timeline: [] },
      NOW,
    );
    expect(hit?.kind).toBe("budget");
  });

  it("reads Paseo's system error rows", () => {
    const timeline = turn("[System Error] You’ve hit your usage limit. Try again at 3:45 PM.");
    expect(detectCodexLimit({ outcome: completed, timeline }, NOW)?.kind).toBe("window");
  });

  it("ignores unrelated failures and anything the model itself wrote", () => {
    expect(
      detectCodexLimit({ outcome: failed("stream disconnected before completion"), timeline: [] }, NOW),
    ).toBeNull();
    expect(detectCodexLimit({ outcome: completed, timeline: turn("All tests pass.") }, NOW)).toBeNull();
    for (const reply of [
      "I added a retry branch for `usage_limit_reached` responses.",
      "Handled the usageLimitExceeded case in the client.",
      "You’ve hit your usage limit is the message users now see.",
    ]) {
      expect(detectCodexLimit({ outcome: completed, timeline: turn(reply) }, NOW)).toBeNull();
    }
  });
});

describe("reset parsing", () => {
  it("rolls a time that already passed today over to tomorrow", () => {
    expect(parseClaudeReset("resets 9am (Asia/Kolkata)", NOW)).toBe("2026-09-24T03:30:00.000Z");
    expect(parseCodexReset("try again at 9:00 AM.", new Date(2026, 8, 23, 10, 0))).toBe(
      new Date(2026, 8, 24, 9, 0).toISOString(),
    );
  });

  it("reads a time in the minute it names as the reset happening now", () => {
    const at = (time: string) => new Date(`2026-09-23T${time}Z`);
    for (const time of ["15:00:00", "15:00:42", "15:01:00"])
      expect(parseClaudeReset("resets 3pm (UTC)", at(time)), time).toBe("2026-09-23T15:00:00.000Z");
    expect(parseClaudeReset("resets 3pm (UTC)", at("15:01:01"))).toBe("2026-09-24T15:00:00.000Z");
    expect(parseCodexReset("try again at 3:45 PM.", new Date(2026, 8, 23, 15, 45, 42))).toBe(
      new Date(2026, 8, 23, 15, 45).toISOString(),
    );
    expect(parseCodexReset("try again at 3:45 PM.", new Date(2026, 8, 23, 15, 47))).toBe(
      new Date(2026, 8, 24, 15, 45).toISOString(),
    );
  });

  it("advances by the local calendar day across a short night", () => {
    expect(parseClaudeReset("resets 9am (America/New_York)", new Date("2026-03-08T04:30Z"))).toBe(
      "2026-03-08T13:00:00.000Z",
    );
  });

  it("uses the next occurrence in a repeated hour and moves forward through a skipped hour", () => {
    const repeated = "resets 1:30am (America/New_York)";
    expect(parseClaudeReset(repeated, new Date("2026-11-01T05:15Z"))).toBe("2026-11-01T05:30:00.000Z");
    expect(parseClaudeReset(repeated, new Date("2026-11-01T05:30:42Z"))).toBe("2026-11-01T05:30:00.000Z");
    expect(parseClaudeReset(repeated, new Date("2026-11-01T05:45Z"))).toBe("2026-11-01T06:30:00.000Z");
    expect(parseClaudeReset("resets 2:30am (America/New_York)", new Date("2026-03-08T06:00Z"))).toBe(
      "2026-03-08T07:30:00.000Z",
    );
  });

  it("reads the dates newer Claude Code builds print", () => {
    // Newer ICU joins the date and time with "at", and either form adds the year when the reset is next year.
    expect(parseClaudeReset("You've hit your weekly limit · resets Sep 25 at 3:30pm (Asia/Calcutta)", NOW)).toBe(
      "2026-09-25T10:00:00.000Z",
    );
    expect(parseClaudeReset("resets Jan 2, 2027 at 9am (UTC)", NOW)).toBe("2027-01-02T09:00:00.000Z");
    expect(parseClaudeReset("resets Jan 2, 2027, 9am (UTC)", NOW)).toBe("2027-01-02T09:00:00.000Z");
    expect(parseClaudeReset("resets Jan 2, 2028 at 9am (UTC)", NOW)).toBe("2028-01-02T09:00:00.000Z");
  });

  it.each([
    ["Mon 12:00am", "2026-09-28T00:00:00.000Z"],
    ["Wed 3am", "2026-09-30T03:00:00.000Z"],
    ["Wed 5pm", "2026-09-23T17:00:00.000Z"],
    ["Mon 12:00am (Asia/Kolkata)", "2026-09-27T18:30:00.000Z"],
  ])("reads a weekly reset's weekday: %s", (when, resetsAt) => {
    // NOW is a Wednesday, 04:30 UTC.
    expect(parseClaudeReset(`You've hit your weekly limit · resets ${when}`, NOW)).toBe(resetsAt);
  });

  it("reads Codex's time whatever the sentence starts with", () => {
    expect(parseCodexReset("You’ve hit your usage limit. Try again at 3:45 PM.", NOW)).toBe("2026-09-23T15:45:00.000Z");
  });

  it("reads an explicit date and year from Codex", () => {
    expect(parseCodexReset("try again at Sep 29, 2026 3:45 PM.", NOW)).toBe(
      new Date(2026, 8, 29, 15, 45).toISOString(),
    );
    // As codex-cli prints it, with an ordinal day.
    for (const [text, day] of [
      ["Oct 1st, 2026 3:45 PM", 1],
      ["Oct 2nd, 2026 3:45 PM", 2],
      ["Oct 3rd, 2026 3:45 PM", 3],
      ["Oct 29th, 2026 3:45 PM", 29],
    ] as const)
      expect(parseCodexReset(`try again at ${text}.`, NOW), text).toBe(new Date(2026, 9, day, 15, 45).toISOString());
  });

  it("limits only the model when Codex says another one still works", () => {
    const limit = (message: string) => detectCodexLimit({ outcome: failed(message), timeline: [], turnId: null }, NOW);
    expect(
      limit(
        "You\u2019ve hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 3:45 PM.",
      ),
    ).toMatchObject({ kind: "window", scope: "gpt-5.3-codex-spark" });
    expect(limit("You\u2019ve hit your usage limit. Try again at 3:45 PM.")).toMatchObject({ scope: null });
  });

  it("returns null when there is no time", () => {
    expect(parseClaudeReset("You've hit your session limit · contact your admin to increase it", NOW)).toBeNull();
    expect(parseCodexReset("You’ve hit your usage limit.", NOW)).toBeNull();
  });

  it("rejects malformed dates and times", () => {
    expect(parseClaudeReset("Claude AI usage limit reached|999999999999999999", NOW)).toBeNull();
    // Epoch milliseconds read as seconds would reset in year 58697, pinning the limit forever.
    expect(parseClaudeReset("Claude AI usage limit reached|1790150000000", NOW)).toBeNull();
    expect(parseClaudeReset("Claude AI usage limit reached|999999999999", NOW)).toBeNull();
    expect(parseClaudeReset("resets 13:00pm (UTC)", NOW)).toBeNull();
    expect(parseCodexReset("try again at Feb 30, 2026 3:45 PM.", NOW)).toBeNull();
  });
});

describe("sign-in failures", () => {
  it("recognises expired Claude logins", () => {
    expect(
      detectClaudeSignOut({ outcome: completed, timeline: turn("Not logged in · Please run /login") }),
    ).not.toBeNull();
    expect(
      detectClaudeSignOut({
        outcome: completed,
        timeline: turn("Failed to authenticate. API Error: 401 OAuth access token is invalid."),
      }),
    ).not.toBeNull();
    // Token renewal failed: signed out, or another process renewed it first. The account counts as
    // signed out only once its sign-in is read again (see `confirmSignedOut`).
    expect(
      detectClaudeSignOut({
        outcome: completed,
        timeline: turn("Failed to authenticate: OAuth session expired and could not be refreshed"),
      }),
    ).not.toBeNull();
    expect(
      detectClaudeSignOut({ outcome: completed, timeline: turn("The login form now validates emails.") }),
    ).toBeNull();
  });

  it.each([
    "Login expired · Please run /login",
    "Login expired · Sign in again to continue",
    "Login reached its time limit · Please run /login",
    "OAuth token revoked · Please run /login",
    "Please run /login · API Error: 401 OAuth access token has expired",
    "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
    "Failed to authenticate: this login reached its time limit",
    "Your account does not have access to Claude. Please login again or contact your administrator.",
    "Your ANTHROPIC_API_KEY belongs to a disabled organization · Update or unset the environment variable",
    "Your organization has disabled API key authentication · Unset ANTHROPIC_API_KEY to use your claude.ai account instead",
  ])("recognises Claude Code's: %s", (message) => {
    expect(detectClaudeSignOut({ outcome: failed(message), timeline: [] })).toBe(message);
  });

  it("recognises a revoked Codex refresh token", () => {
    const message =
      "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.";
    expect(detectCodexSignOut({ outcome: failed(message), timeline: [] })).not.toBeNull();
    expect(detectCodexSignOut({ outcome: failed("stream disconnected"), timeline: [] })).toBeNull();
  });
});

describe("API keys", () => {
  it("sees an Anthropic key out of credit, and not a reply about credit", () => {
    for (const message of [
      "Credit balance is too low",
      "Credit balance too low · Add funds: https://platform.claude.com/settings/billing",
    ])
      expect(detectClaudeLimit({ outcome: failed(message), timeline: [] })).toMatchObject({
        kind: "budget",
        resetsAt: null,
      });
    expect(
      detectClaudeLimit({ outcome: completed, timeline: turn("Credit balance is too low for this order, so I…") }),
    ).toBeNull();
  });

  it("takes only OpenAI's own words about the key for a refused key", () => {
    const refused = (message: string) => detectOpenAiKeyRefusal({ outcome: failed(message), timeline: [] });
    expect(refused("unexpected status 401 Unauthorized: Incorrect API key provided: sk-fake.")).toMatch(/Incorrect/);
    expect(refused('{"error":{"code":"invalid_api_key"}}')).not.toBeNull();
    expect(refused("MCP client for github failed to start: HTTP 401 Unauthorized")).toBeNull();
    expect(detectOpenAiKeyRefusal({ outcome: completed, timeline: turn("Incorrect API key provided") })).toBeNull();
  });
});

describe("lastTurn", () => {
  it("tells a failed last turn by Paseo's error row", () => {
    const timeline = turn("Working on it", "[System Error] exceeded retry limit, last status: 429 Too Many Requests");
    expect(lastTurn(timeline).outcome.kind).toBe("failed");
    expect(lastTurn([...timeline, ...turn("Done.")]).outcome.kind).toBe("completed");
    expect(lastTurn([]).outcome.kind).toBe("completed");
  });
});
