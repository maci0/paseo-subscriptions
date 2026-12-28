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

it("puts the gap on the end of a fill within a point of it, and leaves it out when unknown", () => {
  const gap = (usedPercent: number, elapsed: number | null) =>
    [...elements(bar({ usedPercent, elapsed })())].map(style).find(({ width }) => width === 2)?.left;
  expect(gap(15, 14)).toBe("15%");
  expect(gap(14, 15)).toBe("14%");
  expect(gap(17, 14)).toBe("14%");
  expect(gap(42, 55)).toBe("55%");
  expect(gap(15, null)).toBeUndefined();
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
