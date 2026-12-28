import { afterEach, describe, expect, it, vi } from "vitest";

// Node tests can't load the react-native views beside the plain-text badge.
vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: () => null, View: () => null }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: () => null, useToast: () => ({}) }));

import { resetBadge } from "./reset-confirm";

describe("resetBadge expiry day", () => {
  const previous = process.env.TZ;
  afterEach(() => {
    process.env.TZ = previous;
  });

  it("names a date-only expiry by its own day west of UTC, not the previous day", () => {
    // `2027-02-28` parses as UTC midnight; in America/New_York that instant is Feb 27 locally.
    process.env.TZ = "America/New_York";
    expect(resetBadge(1, undefined, "2027-02-28")).toContain("use by Feb 28");
    // An instant keeps the viewer's local day: 02:00Z is still Feb 27 in New York.
    expect(resetBadge(1, undefined, "2027-02-28T02:00:00.000Z")).toContain("use by Feb 27");
  });
});
