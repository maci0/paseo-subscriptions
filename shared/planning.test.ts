import { expect, it } from "vitest";
import type { AccountView } from "./model";
import { formatDay } from "./format";
import { localDay, nextActions } from "./planning";

const now = Date.parse("2027-02-26T12:00:00Z");

it("counts the room left in a window up to the account's own maximum", () => {
  const account = (usedPercent: number, quotaCeilings?: Record<string, number>) =>
    ({
      label: "Work",
      status: "ready",
      quotaCeilings,
      usage: { windows: [{ id: "seven_day", label: "Weekly", usedPercent, resetsAt: "2027-02-27T00:00:00Z" }] },
    }) as unknown as AccountView;
  const left = (view: AccountView) => {
    const actions = nextActions([view], now);
    expect(nextActions([view], now, true)).toBe(actions.length);
    return actions.map((action) => action.replace(/ until\s.*/, ""));
  };
  expect(left(account(48))).toEqual(["Work · Weekly: 52%\u00a0left"]);
  expect(left(account(48, { five_hour: 50 }))).toEqual(["Work · Weekly: 52%\u00a0left"]);
  expect(left(account(10, { seven_day: 50 }))).toEqual(["Work · Weekly: 40%\u00a0left"]);
  // Routing stops at 50%, so 2% is left, not 52%.
  expect(left(account(48, { seven_day: 50 }))).toEqual([]);
});

it("drops a renewal date once it has passed, and keeps it through its own day", () => {
  const account = (date: string) =>
    ({
      label: "Work",
      planSettings: { kind: "renewal", date, estimated: false },
      billing: { date: "2027-03-15", estimated: false },
    }) as AccountView;
  const day = (offset: number) => localDay(now + offset * 86_400_000);
  expect(nextActions([account(day(0))], now)).toEqual([`Work · Review renewal on ${formatDay(day(0), now)}`]);
  expect(nextActions([account(day(-1))], now)).toEqual([]);
  expect(nextActions([account(day(-1))], now, true)).toBe(0);
});
