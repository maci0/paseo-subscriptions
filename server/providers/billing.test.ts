import { expect, it } from "vitest";
import { billingInstant, claudeBilling, nextMonthly } from "./billing";

const at = (iso: string) => Date.parse(iso);

it("finds the next monthly anniversary after now", () => {
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-18T00:00:00Z"))).toBe("2027-01-15");
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-14T00:00:00Z"))).toBe("2026-12-15");
  // On the anniversary day before its time, that day; after it, next month.
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-15T09:59:59Z"))).toBe("2026-12-15");
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-15T10:00:00Z"))).toBe("2027-01-15");
  // Right after the start, one month on.
  expect(nextMonthly(at("2026-12-17T00:00:00Z"), at("2026-12-18T00:00:00Z"))).toBe("2027-01-17");
});

it("lands a 29th to 31st start on a shorter month's last day", () => {
  expect(nextMonthly(at("2026-01-31T12:00:00Z"), at("2026-02-01T00:00:00Z"))).toBe("2026-02-28");
  expect(nextMonthly(at("2027-01-31T12:00:00Z"), at("2028-02-01T00:00:00Z"))).toBe("2028-02-29");
  expect(nextMonthly(at("2026-01-31T12:00:00Z"), at("2026-04-01T00:00:00Z"))).toBe("2026-04-30");
  // The clamp is per month: May has its 31st again.
  expect(nextMonthly(at("2026-01-31T12:00:00Z"), at("2026-05-01T00:00:00Z"))).toBe("2026-05-31");
  expect(nextMonthly(at("2026-03-30T00:00:00Z"), at("2027-02-01T00:00:00Z"))).toBe("2027-02-28");
});

it("reads only strict, existing, in-range instants", () => {
  expect(billingInstant("2026-01-15T10:00:00Z")).toBe(at("2026-01-15T10:00:00Z"));
  expect(billingInstant("2026-01-15T10:00:00.123456+02:00")).toBe(at("2026-01-15T08:00:00.123Z"));
  expect(billingInstant(1_768_471_200)).toBe(1_768_471_200_000);
  for (const bad of [
    "2026-02-31T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-15T24:00:00Z",
    "2026-01-15",
    "2026-01-15T10:00:00",
    "1999-01-01T00:00:00Z",
    "2200-01-01T00:00:00Z",
    ` 2026-01-15T10:00:00Z`,
    "x".repeat(100),
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    {},
    ["2026-01-15T10:00:00Z"],
  ])
    expect(billingInstant(bad)).toBeNull();
});

it("estimates Claude's renewal only for an active subscription", () => {
  const now = at("2026-12-18T00:00:00Z");
  const organization = { subscription_status: "active", subscription_created_at: "2026-03-31T08:00:00Z" };
  expect(claudeBilling(organization, now)).toEqual({ date: "2026-12-31", estimated: true });
  expect(claudeBilling({ ...organization, subscription_status: "canceled" }, now)).toBeNull();
  expect(claudeBilling({ ...organization, subscription_created_at: "soon" }, now)).toBeNull();
  // A start in the future is not a subscription that renews.
  expect(claudeBilling({ ...organization, subscription_created_at: "2027-01-01T00:00:00Z" }, now)).toBeNull();
  expect(claudeBilling(null, now)).toBeNull();
  expect(claudeBilling("active", now)).toBeNull();
});
