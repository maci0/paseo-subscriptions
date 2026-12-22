import { describe, expect, it } from "vitest";
import {
  CodexFastUntilSchema,
  CodexFastZoneSchema,
  codexFastDeadline,
  codexFastExpiresAt,
  codexFastLive,
} from "./codex-fast-date";

describe("CodexFastUntilSchema", () => {
  it("takes a real calendar date or empty (clear), and rejects the rest", () => {
    expect(CodexFastUntilSchema.safeParse("2026-11-24").success).toBe(true);
    expect(CodexFastUntilSchema.safeParse("").success).toBe(true);
    // 2026 is not a leap year analogue: Feb 30 and Feb 29/2026 never existed; both must fail
    // rather than roll over, so a mistyped date cannot silently become a different deadline.
    expect(CodexFastUntilSchema.safeParse("2026-02-30").success).toBe(false);
    expect(CodexFastUntilSchema.safeParse("2026-02-29").success).toBe(false);
    expect(CodexFastUntilSchema.safeParse("2028-02-29").success).toBe(true);
    expect(CodexFastUntilSchema.safeParse("24/11/2026").success).toBe(false);
    expect(CodexFastUntilSchema.safeParse("2026-11-24T00:00:00Z").success).toBe(false);
    expect(CodexFastUntilSchema.safeParse(undefined).success).toBe(false);
    expect(CodexFastUntilSchema.safeParse(20261124).success).toBe(false);
  });

  it("expires at midnight UTC at the end of the inclusive date", () => {
    expect(codexFastExpiresAt("2026-11-24")).toBe(Date.parse("2026-11-25T00:00:00Z"));
    // A full timestamp is not a date the schema accepts; it parses to NaN, so callers comparing
    // `now < codexFastExpiresAt(...)` never treat garbage as a live Fast deadline.
    expect(Number.isNaN(codexFastExpiresAt("2026-11-24T00:00:00Z"))).toBe(true);
    expect(Number.isNaN(codexFastExpiresAt(undefined))).toBe(true);
    expect(Number.isNaN(codexFastExpiresAt(""))).toBe(true);
    expect(Number.isNaN(codexFastExpiresAt("not-a-date"))).toBe(true);
    // `Date.parse` rolls an impossible day into the next month (Feb 30 -> Mar 2), which would
    // keep Fast live days past the picked day; an impossible date is unknown in every zone.
    expect(Number.isNaN(codexFastExpiresAt("2026-02-30"))).toBe(true);
    expect(Number.isNaN(codexFastExpiresAt("2026-04-31"))).toBe(true);
    expect(Number.isNaN(codexFastDeadline("2026-02-30", "UTC"))).toBe(true);
    expect(Number.isNaN(codexFastDeadline("2026-02-30", undefined))).toBe(true);
    expect(codexFastLive("2026-02-30", undefined, Date.parse("2026-03-01T12:00:00Z"))).toBe(false);
  });

  it("ends the picked date at midnight in its zone, across DST", () => {
    // America/New_York springs forward 2026-03-08 and falls back 2026-11-01; the deadline is
    // local midnight at the end of the picked day, not UTC midnight shifted by a fixed offset.
    expect(new Date(codexFastDeadline("2026-03-07", "America/New_York")).toISOString()).toBe(
      "2026-03-08T05:00:00.000Z",
    );
    expect(new Date(codexFastDeadline("2026-03-08", "America/New_York")).toISOString()).toBe(
      "2026-03-09T04:00:00.000Z",
    );
    expect(new Date(codexFastDeadline("2026-10-31", "America/New_York")).toISOString()).toBe(
      "2026-11-01T04:00:00.000Z",
    );
    expect(new Date(codexFastDeadline("2026-11-01", "America/New_York")).toISOString()).toBe(
      "2026-11-02T05:00:00.000Z",
    );
    // East of UTC the UTC deadline would end the day early; ahead zones end it late.
    expect(new Date(codexFastDeadline("2026-11-24", "Asia/Kolkata")).toISOString()).toBe("2026-11-24T18:30:00.000Z");
    expect(new Date(codexFastDeadline("2028-02-29", "America/New_York")).toISOString()).toBe(
      "2028-03-01T05:00:00.000Z",
    );
    expect(Number.isNaN(codexFastDeadline("2026-02-30", "America/New_York"))).toBe(true);
    // Santiago springs forward at midnight: 2026-09-06 00:00 never happens (23:59 -04 is
    // followed by 01:00 -03), so the end of Sep 5 is that first instant of Sep 6, 04:00Z,
    // not an hour earlier, inside Sep 5, where naive offset iteration oscillates.
    expect(new Date(codexFastDeadline("2026-09-05", "America/Santiago")).toISOString()).toBe(
      "2026-09-06T04:00:00.000Z",
    );
    expect(new Date(codexFastDeadline("2026-09-06", "America/Santiago")).toISOString()).toBe(
      "2026-09-07T03:00:00.000Z",
    );
    // Havana falls back at midnight: Nov 1 00:00 happens twice; the end of Oct 31 is the first.
    expect(new Date(codexFastDeadline("2026-10-31", "America/Havana")).toISOString()).toBe("2026-11-01T04:00:00.000Z");
    // A stored zone this runtime no longer knows reads as UTC (the zone-less meaning) instead
    // of throwing out of every Fast check. So does a fixed offset, which is no named zone: the
    // schema refuses it on pick, so it only gets here from a hand-edited registry.
    expect(codexFastDeadline("2026-11-24", "Not/AZone")).toBe(codexFastExpiresAt("2026-11-24"));
    expect(codexFastLive("2026-11-24", "Not/AZone", Date.parse("2026-11-24T20:00:00Z"))).toBe(true);
    // East of UTC the picked day ends before UTC midnight: 20:00Z on the 24th is already the
    // 25th in Kolkata, so the UTC deadline must not keep Fast live.
    expect(codexFastLive("2026-11-24", "Asia/Kolkata", Date.parse("2026-11-24T20:00:00Z"))).toBe(false);
    expect(codexFastLive("2026-11-24", "Asia/Kolkata", Date.parse("2026-11-24T18:00:00Z"))).toBe(true);
  });

  it("takes a named zone, not a fixed offset", () => {
    expect(CodexFastZoneSchema.safeParse("Europe/Warsaw").success).toBe(true);
    expect(CodexFastZoneSchema.safeParse(undefined).success).toBe(true);
    expect(CodexFastZoneSchema.safeParse("+02:00").success).toBe(false);
    expect(CodexFastZoneSchema.safeParse("").success).toBe(false);
    expect(CodexFastZoneSchema.safeParse("Not/AZone").success).toBe(false);
  });
});
