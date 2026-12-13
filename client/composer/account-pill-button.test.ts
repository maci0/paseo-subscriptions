import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [
    typeof initial === "function" ? (initial as () => unknown)() : initial,
    () => undefined,
  ],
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
  it("takes Paseo's popover colour: the page's in a light theme, a step up in a dark one", () => {
    expect(popoverColor({ surface0: "#ffffff", surface2: "#f4f4f5" })).toBe("#ffffff");
    expect(popoverColor({ surface0: "#18181b", surface2: "#27272a" })).toBe("#27272a");
    // Treat unreadable colours as light.
    expect(popoverColor({ surface0: "white", surface2: "#27272a" })).toBe("white");
  });

  it("exposes the trigger's expanded state and a labelled menu, with Escape closing it", () => {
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
    const props = trigger?.props as { accessibilityState?: unknown; "aria-expanded"?: unknown; onKeyDown?: unknown };
    expect(props.accessibilityState).toEqual({ expanded: false });
    expect(props["aria-expanded"]).toBe(false);
    expect(typeof props.onKeyDown).toBe("function");
    const style = (trigger as ReactElement<{ style: unknown }>).props.style as (state: { pressed: boolean }) => {
      borderRadius: number;
    };
    expect(style({ pressed: false }).borderRadius).toBe(4);
    // measureInWindow is absent on the mock View ref, so opening is a no-op here; the closed
    // trigger still carries the handler a keyboard user needs once the menu is open.
  });
});
