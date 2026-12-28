import { afterEach, describe, expect, it, vi } from "vitest";
import {
  controlShown,
  forgetControlsShown,
  inDialog,
  onScreen,
  setControlShown,
  subscribeControlShown,
  watchControl,
} from "./control-visibility";

afterEach(() => forgetControlsShown());

describe("which agents' Account controls are on screen", () => {
  it("counts an agent as shown while any of its mounts is, and says when that changes", () => {
    const changed = vi.fn();
    const stop = subscribeControlShown(changed);
    const toolbar = {};
    const sheet = {};
    setControlShown("a", toolbar, true);
    setControlShown("a", sheet, true);
    expect(controlShown("a")).toBe("list");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenLastCalledWith("a");
    setControlShown("a", toolbar, false);
    expect(controlShown("a")).toBe("list");
    setControlShown("a", sheet, false);
    expect(controlShown("a")).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
    // A mount going off that was never on changes nothing.
    setControlShown("b", {}, false);
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    setControlShown("a", toolbar, true);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("says whether a visible control opens the whole menu, and tells when that changes", () => {
    const changed = vi.fn();
    const stop = subscribeControlShown(changed);
    const toolbar = {};
    setControlShown("a", {}, true);
    setControlShown("a", toolbar, true, true);
    expect(controlShown("a")).toBe("menu");
    expect(changed).toHaveBeenCalledTimes(2);
    setControlShown("a", toolbar, true, false);
    expect(controlShown("a")).toBe("list");
    expect(changed).toHaveBeenCalledTimes(3);
    stop();
  });

  it("counts a control in the composer's sheet as a list, whatever it opens in the toolbar", () => {
    let dialog: object | null = null;
    const node = { checkVisibility: () => true, closest: () => dialog };
    const watcher = watchControl(
      "a",
      () => node,
      vi.fn(),
      500,
      () => true,
    );
    expect(controlShown("a")).toBe("menu");
    dialog = {};
    watcher.check();
    expect(controlShown("a")).toBe("list");
    watcher.stop();
    expect(controlShown("a")).toBeNull();
  });

  it("asks a web element whether it's visible, counting hidden and transparent as off screen", () => {
    const checkVisibility = vi.fn(() => true);
    expect(onScreen({ checkVisibility })).toBe(true);
    expect(checkVisibility).toHaveBeenCalledWith({ opacityProperty: true, visibilityProperty: true });
    expect(onScreen({ checkVisibility: () => false })).toBe(false);
  });

  it("counts a view that can't say (a phone app's) as off screen, so the account button stays", () => {
    expect(onScreen(null)).toBe(false);
    expect(onScreen({})).toBe(false);
    expect(
      onScreen({
        checkVisibility() {
          throw new Error("detached");
        },
      }),
    ).toBe(false);
  });

  it("tells a control in one of Paseo's dialogs (the composer's sheet) from one in the toolbar", () => {
    const closest = vi.fn((_selector: string) => ({}));
    expect(inDialog({ closest })).toBe(true);
    expect(closest).toHaveBeenCalledWith('[role="dialog"], [aria-modal="true"]');
    expect(inDialog({ closest: () => null })).toBe(false);
    // A phone app's view can't say.
    expect(inDialog({})).toBe(false);
    expect(inDialog(null)).toBe(false);
  });

  it("checks a mount at once, on the timer, and whenever asked (its view's onLayout), until stopped", () => {
    vi.useFakeTimers();
    try {
      let visible = true;
      let dialog: object | null = null;
      const node = { checkVisibility: () => visible, closest: () => dialog };
      const inSheet = vi.fn();
      const watcher = watchControl("a", () => node, inSheet, 500);
      expect(controlShown("a")).toBe("list");
      expect(inSheet).toHaveBeenCalledExactlyOnceWith(false);
      // Its tab goes out of view: seen when laid out again, without waiting for the timer.
      visible = false;
      watcher.check();
      expect(controlShown("a")).toBeNull();
      visible = true;
      dialog = {};
      vi.advanceTimersByTime(499);
      expect(controlShown("a")).toBeNull();
      vi.advanceTimersByTime(1);
      expect(controlShown("a")).toBe("list");
      expect(inSheet.mock.calls).toEqual([[false], [true]]);
      // After removal, neither timer nor late layout restores visibility.
      watcher.stop();
      expect(controlShown("a")).toBeNull();
      watcher.check();
      vi.advanceTimersByTime(1_000);
      expect(controlShown("a")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
