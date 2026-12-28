import { afterEach, describe, expect, it, vi } from "vitest";
import { type SwitchRow, SwitchRowSchema } from "../shared/timeline";

// Node tests can't load the react-native views beside this plain-text row note.
vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: () => null, View: () => null }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: () => null }));
vi.mock("./minute", () => ({ useMinute: () => undefined }));

import { describeRow, SwitchRowView } from "./switch-row";

const at = "2026-11-11T00:00:00.000Z";

function row(patch: Partial<SwitchRow>): SwitchRow {
  return SwitchRowSchema.parse({
    family: "claude",
    from: "marketing",
    to: "hello",
    reason: "exhausted",
    resetsAt: null,
    continued: true,
    continuedIn: null,
    toFamily: null,
    toProvider: null,
    outcome: "switched",
    detail: null,
    at,
    ...patch,
  });
}

describe("describing a switch row", () => {
  afterEach(() => vi.useRealTimers());

  it("says when the limit resets until it has", () => {
    vi.useFakeTimers({ now: Date.parse(at) });
    const resetsAt = "2026-11-11T02:14:00.000Z";
    const fork = { toProvider: "opencode", to: "OpenCode", continuedIn: { agentId: "fork-1", title: "Fix" } } as const;
    const notes = () =>
      [row({ reason: "limit", resetsAt }), row({ resetsAt, outcome: "stayed" }), row({ resetsAt, ...fork })].map(
        describeRow,
      );
    const [limit, stayed, forked] = notes();
    expect(limit).toBe("marketing hit its usage limit (resets in\u00a02h\u00a014m). Switched to hello and carried on.");
    expect(stayed).toContain("at its limit; marketing resets in\u00a02h\u00a014m.");
    expect(forked).toContain("at its limit (marketing resets in\u00a02h\u00a014m), so the work");
    vi.setSystemTime(Date.parse(resetsAt) + 72 * 3_600_000);
    const [later, laterStayed, laterForked] = notes();
    expect(later).toBe("marketing hit its usage limit. Switched to hello and carried on.");
    expect(laterStayed).toContain("Every Claude account is at its limit. Add another");
    expect(laterForked).toContain("Every Claude account is at its limit, so the work");
  });

  it("names the Antigravity account and tab after a quota handoff", () => {
    expect(
      describeRow(
        row({
          family: "antigravity",
          reason: "limit",
          outcome: "continued",
          continuedIn: { agentId: "agy-next", title: "Fix the build (continued)" },
        }),
      ),
    ).toBe("marketing hit its usage limit. This task continues in “Fix the build (continued)” on hello.");
  });

  it("names the ChatGPT account a fork moved to, as before", () => {
    const note = describeRow(
      row({
        reason: "exhausted",
        to: "hello",
        toFamily: "codex",
        continuedIn: { agentId: "fork-1", title: "Fix the build (continued on ChatGPT)" },
        outcome: "continued",
      }),
    );
    expect(note).toBe(
      "Every Claude account is at its limit, so the work continues on ChatGPT in a new agent: “Fix the build (continued on ChatGPT)” (hello).",
    );
  });

  it("says an OpenCode fork continues there, with no account to name", () => {
    const note = describeRow(
      row({
        reason: "exhausted",
        to: "OpenCode",
        toFamily: null,
        toProvider: "opencode",
        continuedIn: { agentId: "fork-2", title: "Fix the build (continued on OpenCode)" },
        outcome: "continued",
      }),
    );
    expect(note).toBe(
      "Every Claude account is at its limit, so the work continues on OpenCode in a new agent: “Fix the build (continued on OpenCode)”.",
    );
  });

  it.each([
    [
      "up-to-date",
      "The work is already up to date in “Fix the build (continued on OpenCode)” on OpenCode; Paseo Subscriptions sent nothing new. DETAIL",
    ],
    [
      "found",
      "Paseo Subscriptions found the existing continuation “Fix the build (continued on OpenCode)” but couldn't tell what it has received. Nothing was sent; open that chat to check it against the latest instructions. DETAIL",
    ],
    [
      "uncertain",
      "Paseo Subscriptions couldn't confirm its last handoff to “Fix the build (continued on OpenCode)”. Nothing more was sent; open that chat before retrying. DETAIL",
    ],
  ] as const)("describes a %s fork without claiming it continued", (delivery, expected) => {
    const note = describeRow(
      row({
        reason: "manual",
        to: "OpenCode",
        toProvider: "opencode",
        continuedIn: { agentId: "fork-2", title: "Fix the build (continued on OpenCode)" },
        outcome: "stayed",
        delivery,
        detail: "DETAIL",
      }),
    );
    expect(note).toBe(expected);
    expect(note).not.toContain("in a new agent");
  });

  it("points an uncertain fork row at the known agent ID when the target has no title", () => {
    const note = describeRow(
      row({
        reason: "manual",
        to: "OpenCode",
        toProvider: "opencode",
        continuedIn: { agentId: "fork-9", title: "OpenCode agent fork-9" },
        outcome: "stayed",
        delivery: "uncertain",
        detail: null,
      }),
    );
    expect(note).toContain("fork-9");
    expect(note).not.toMatch(/continues on|opened|in a new agent/);
  });

  it("keeps a refused fork a stayed row that says why", () => {
    const note = describeRow(
      row({
        reason: "exhausted",
        to: "marketing",
        outcome: "stayed",
        detail:
          "The saved OpenCode model is no longer in this host's catalog. Pick one in Paseo Subscriptions' settings.",
      }),
    );
    expect(note).toBe(
      "Every Claude account is at its limit. Add another account, wait or use a banked reset from the account button. The saved OpenCode model is no longer in this host's catalog. Pick one in Paseo Subscriptions' settings.",
    );
  });

  it("says a move before the limit left an account nearly at its limit", () => {
    const note = describeRow(row({ reason: "near_limit", from: "work", to: "personal", continued: false }));
    expect(note).toBe("work is nearly at its usage limit. Switched to personal.");
  });

  it("says a pacing move left an account close to its 5-hour limit", () => {
    const note = describeRow(row({ reason: "pacing", from: "work", to: "personal", continued: false }));
    expect(note).toBe("work is close to its 5-hour limit. Switched to personal.");
  });

  it.each([
    ["claude", true],
    ["codex", true],
    ["antigravity", false],
    ["grok", false],
    ["pi", false],
  ] as const)("suggests a banked reset only where there are any: %s", (family, suggested) => {
    const note = describeRow(row({ family, outcome: "stayed", continued: false }));
    expect(note.includes("banked reset")).toBe(suggested);
    expect(note).toMatch(/Add another account(, wait or use a banked reset from the account button| or wait)\.$/);
  });

  it("announces a used reset as that, not as a warning", () => {
    const data = row({ reason: "limit", outcome: "reset", detail: "Limits reset." });
    const theme = { colors: { statusWarning: "warning", foregroundMuted: "muted" } };
    const view = SwitchRowView({ item: { data }, theme } as never) as { props: { accessibilityLabel: string } };
    expect(view.props.accessibilityLabel).toMatch(/^Reset used: /);
  });
});
