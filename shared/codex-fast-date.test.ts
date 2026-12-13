import { describe, expect, it } from "vitest";
import { CodexFastUntilSchema, codexFastExpiresAt } from "./codex-fast-date";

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
  });
});
