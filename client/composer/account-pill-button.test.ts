import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const focus = vi.fn();
const setState = vi.fn();
let pressed = false;
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [pressed ? { x: 0, y: 500, width: 120 } : initial, setState],
  useEffect: () => undefined,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  Modal: "Modal",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ width: 1200, height: 800 }),
}));

const { AccountPillButton, popoverColor } = await import("./account-pill-button");

function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap((child) => elements(child));
  if (!isValidElement(node)) return [];
  const props = node.props as { children?: ReactNode };
  return [node, ...elements(props.children)];
}
const host = {
  theme: {
    colors: {
      surface0: "#fff",
      surface1: "#eee",
      surface2: "#ddd",
      border: "#ccc",
      foreground: "#000",
      foregroundMuted: "#666",
    },
  },
} as never;

describe("the account control's menu", () => {
  beforeEach(() => {
    pressed = false;
    setState.mockClear();
    focus.mockClear();
  });

  it("takes Paseo's popover colour: the page's in a light theme, a step up in a dark one", () => {
    expect(popoverColor({ surface0: "#ffffff", surface2: "#f4f4f5" })).toBe("#ffffff");
    expect(popoverColor({ surface0: "#18181b", surface2: "#27272a" })).toBe("#27272a");
    // Treat unreadable colours as light.
    expect(popoverColor({ surface0: "white", surface2: "#27272a" })).toBe("white");
  });

  it("exposes the trigger's expanded state and a labelled menu, with Escape closing it", () => {
    pressed = true;
    const tree = AccountPillButton({
      host,
      agentId: "a1",
      title: "Account: Work",
      icon: "Users",
      label: "Work",
      Menu: () => null,
    } as never);
    const all = elements(tree);
    const trigger = all.find(
      (e) =>
        e.type === "Pressable" && (e.props as { accessibilityLabel?: string }).accessibilityLabel === "Account: Work",
    );
    expect(trigger).toBeDefined();
    const props = trigger?.props as {
      accessibilityState?: unknown;
      "aria-expanded"?: unknown;
      ref: { current: { focus(): void } | null };
    };
    props.ref.current = { focus };
    expect(props.accessibilityState).toEqual({ expanded: true });
    expect(props["aria-expanded"]).toBe(true);
    expect(
      all.some((node) => node.props && (node.props as { accessibilityRole?: string }).accessibilityRole === "menu"),
    ).toBe(true);
    const style = (trigger as ReactElement<{ style: unknown }>).props.style as (state: { pressed: boolean }) => {
      borderRadius: number;
    };
    expect(style({ pressed: false }).borderRadius).toBe(4);
    const keyboard = tree.props as {
      onKeyDown(event: { key: string; defaultPrevented: boolean; preventDefault(): void }): void;
    };
    const preventDefault = vi.fn();
    keyboard.onKeyDown({ key: "Escape", defaultPrevented: false, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(setState).toHaveBeenCalledWith(null);
    expect(focus).toHaveBeenCalledOnce();
  });
});
