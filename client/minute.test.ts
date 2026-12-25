import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { everyMinute, useMinute } from "./minute";
import { type Element, mount } from "./render.test-support";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("./render.test-support")).hooks,
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("calls every listener each minute from one timer, which ends with the last listener", () => {
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = everyMinute(first);
  const stopSecond = everyMinute(second);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(120_000);
  expect([first, second].map((listener) => listener.mock.calls.length)).toEqual([2, 2]);
  stopFirst();
  stopFirst();
  vi.advanceTimersByTime(60_000);
  expect([first, second].map((listener) => listener.mock.calls.length)).toEqual([2, 3]);
  stopSecond();
  expect(vi.getTimerCount()).toBe(0);
  const stopAgain = everyMinute(first);
  expect(vi.getTimerCount()).toBe(1);
  stopAgain();
  expect(vi.getTimerCount()).toBe(0);
});

it("runs no timer for a component that isn't mounted", () => {
  const component = mount(() => {
    useMinute();
    return null as unknown as Element;
  }, {});
  expect(vi.getTimerCount()).toBe(0);
  component();
  component();
  expect(vi.getTimerCount()).toBe(1);
  component.unmount();
  expect(vi.getTimerCount()).toBe(0);
});
