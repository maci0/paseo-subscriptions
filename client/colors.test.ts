import { describe, expect, it } from "vitest";
import { isLight, quotaColor, quotaPalette, tooltipBox } from "./colors";

describe("quota colors", () => {
  const dark = quotaPalette("#000000");
  const light = quotaPalette("#ffffff");
  const mid = quotaPalette("#808080");

  it("uses the dark palette only on near-black surfaces and the light one only on near-white", () => {
    expect(dark?.normal).toBe("#5aa6e0");
    expect(light?.normal).toBe("#12659b");
    // Between the bands (max > 47 and min < 228) every accent would miss 4.5:1, so defer to the theme.
    expect(mid).toBeNull();
    expect(quotaPalette("#2f2f2f")).toEqual(dark);
    expect(quotaPalette("#303030")).toBeNull();
    expect(quotaPalette("#e4e4e4")).toEqual(light);
    expect(quotaPalette("#e3e3e3")).toBeNull();
    // Three-digit and alpha-suffixed hex read the same; unreadable colors defer too.
    expect(quotaPalette("#fff")).toEqual(light);
    expect(quotaPalette("#000000ff")).toEqual(dark);
    expect(quotaPalette("red")).toBeNull();
  });

  it("colors by the rounded percent: warn from 70, critical from 90", () => {
    expect(quotaColor(dark, 69.4, "fg")).toBe("#5aa6e0");
    expect(quotaColor(dark, 69.5, "fg")).toBe("#e0a030");
    expect(quotaColor(dark, 89.4, "fg")).toBe("#e0a030");
    expect(quotaColor(dark, 89.5, "fg")).toBe("#f56b6b");
    expect(quotaColor(light, 95, "fg")).toBe("#bc3232");
    // No palette (mid-tone surface): the bar takes the theme foreground, never a low-contrast accent.
    expect(quotaColor(mid, 95, "fg")).toBe("fg");
    expect(quotaColor(null, 95, "fg")).toBe("fg");
  });

  it("reads a color as light only when its luminance clears the midpoint", () => {
    expect(isLight("#ffffff")).toBe(true);
    expect(isLight("#000000")).toBe(false);
    expect(isLight("#818181")).toBe(true);
    expect(isLight("#7f7f7f")).toBe(false);
    // Unreadable colors are treated as light, so the popover keeps the page color.
    expect(isLight("white")).toBe(true);
  });
});

it("takes Paseo's tooltip color: the page's in a light theme, a step up in a dark one", () => {
  const color = (surface0: string, surface2: string) =>
    tooltipBox({ surface0, surface2, border: "#ccc" }).backgroundColor;
  expect(color("#ffffff", "#f4f4f5")).toBe("#ffffff");
  expect(color("#18181b", "#27272a")).toBe("#27272a");
  // Treat unreadable colors as light.
  expect(color("white", "#27272a")).toBe("white");
});
