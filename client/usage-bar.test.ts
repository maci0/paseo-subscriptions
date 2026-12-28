import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { drawn, elements, find, mount, theme } from "./render.test-support";
import { UsageBar } from "./ui";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("./render.test-support")).hooks,
  memo: (component: unknown) => component,
}));
vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));

const bar = (props: { usedPercent: number; elapsed?: number | null; ceiling?: number }, onCeiling = vi.fn()) =>
  mount(UsageBar as unknown as (props: unknown) => ReactNode, {
    theme,
    label: "Weekly",
    reset: null,
    windowId: "seven_day",
    elapsed: null,
    ceiling: 100,
    onCeiling,
    ...props,
  });
const style = (element: { props: Record<string, unknown> }) => (element.props.style ?? {}) as Record<string, unknown>;

it("puts the gap on the end of a fill within a point of it, and leaves it out when unknown or beside the thumb", () => {
  const gap = (usedPercent: number, elapsed: number | null, ceiling = 100) =>
    [...elements(bar({ usedPercent, elapsed, ceiling })())].map(style).find(({ width }) => width === 2)?.left;
  expect(gap(15, 14)).toBe("15%");
  expect(gap(14, 15)).toBe("14%");
  expect(gap(17, 14)).toBe("14%");
  expect(gap(42, 55)).toBe("55%");
  expect(gap(15, null)).toBeUndefined();
  expect([gap(91, 95), gap(91, 96), gap(42, 80, 85), gap(42, 83, 85), gap(42, 90, 85)]).toEqual([
    "95%",
    undefined,
    "80%",
    undefined,
    "90%",
  ]);
});

it("mentions the gap in the tooltip only when the bar shows it", () => {
  const tip = (elapsed: number | null) =>
    find(bar({ usedPercent: 91, elapsed })(), (element) => typeof element.props.text === "string").props.text;
  expect(tip(55)).toBe("55% of this window has passed (the gap in the bar)");
  expect(tip(96)).toBe("96% of this window has passed");
  expect(tip(null)).toBe("");
});

it("moves the quota maximum with the keyboard and stays between 1% and 100%", () => {
  const press = (key: string, ceiling: number) => {
    const onCeiling = vi.fn();
    const preventDefault = vi.fn();
    const slider = find(
      bar({ usedPercent: 20, ceiling }, onCeiling)(),
      (element) => element.props.accessibilityRole === "adjustable",
      drawn,
    );
    (slider.props.onKeyDown as (event: unknown) => void)({ key, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(onCeiling.mock.calls.length);
    return onCeiling.mock.calls[0]?.[1];
  };
  expect(["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"].map((key) => press(key, 50))).toEqual([49, 49, 51, 51]);
  expect(["PageDown", "PageUp", "Home", "End"].map((key) => press(key, 50))).toEqual([40, 60, 1, 100]);
  expect(press("PageDown", 5)).toBe(1);
  expect(press("PageUp", 95)).toBe(100);
  expect(press("Tab", 50)).toBeUndefined();
});
