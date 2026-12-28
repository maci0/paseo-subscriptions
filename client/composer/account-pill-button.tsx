import type { PluginButtonContentProps, PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, useWindowDimensions, View, type ViewStyle } from "react-native";
import { popoverShadow, tooltipBox } from "../colors";
import { targetSize } from "../ui";
import { MENU_PADDING } from "./account-menu";

/** Sized as Paseo's own message box controls. Fits the provider and both names of a move. */
const CONTROL = {
  minHeight: 28,
  paddingHorizontal: 8,
  gap: 4,
  iconSize: 16,
  chevronSize: 14,
  fontSize: 14,
  maxWidth: 320,
};
/** Paseo's lists, tall enough for a dozen accounts where the window is. */
const POPOVER = {
  offset: 6,
  margin: 8,
  minWidth: 280,
  maxWidth: 420,
  maxHeight: 600,
  radius: 8,
  padding: MENU_PADDING,
};
/** Paseo's tooltips: above, centered, 6 from the button, at most 280 wide. */
const TOOLTIP = {
  offset: 6,
  maxWidth: 280,
  delayMs: 300,
};
/** Only the web draws this control; native apps get a list. A Modal under a Paseo dialog can hang the app.
 * RN's ViewStyle has no "fixed" (web-only), so it widens to the style's own type once. */
const FIXED: ViewStyle["position"] = "fixed" as ViewStyle["position"];

interface AccountPillButtonProps {
  host: PluginHostProps;
  agentId: string;
  /** The account button's tooltip, shown on hover and read out for the control. */
  title: string;
  icon: string;
  label: string;
  Menu: ComponentType<PluginButtonContentProps>;
}

interface Anchor {
  x: number;
  y: number;
  width: number;
}

export function AccountPillButton({ host, agentId, title, icon, label, Menu }: AccountPillButtonProps) {
  const trigger = useRef<View>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [tip, setTip] = useState<Anchor | null>(null);
  const hovering = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screen = useWindowDimensions();
  const { colors } = host.theme;
  const measure = (then: (anchor: Anchor) => void) => {
    const node = trigger.current;
    if (!node) return;
    node.measureInWindow((x, y, width) => then({ x, y, width }));
  };
  const stopHover = () => {
    if (hovering.current) clearTimeout(hovering.current);
    hovering.current = null;
    setTip(null);
  };
  const open = () => {
    stopHover();
    measure(setAnchor);
  };
  const close = () => {
    setAnchor(null);
    trigger.current?.focus();
  };
  const onEscape = (event: { key: string; defaultPrevented: boolean; preventDefault(): void }) => {
    if (event.key !== "Escape" || event.defaultPrevented || !anchor) return;
    event.preventDefault();
    close();
  };
  const hoverIn = () => {
    if (hovering.current) clearTimeout(hovering.current);
    hovering.current = setTimeout(() => {
      hovering.current = null;
      measure(setTip);
    }, TOOLTIP.delayMs);
  };
  useEffect(
    () => () => {
      if (hovering.current) clearTimeout(hovering.current);
    },
    [],
  );

  const left = anchor
    ? Math.max(POPOVER.margin, Math.min(anchor.x, screen.width - POPOVER.minWidth - POPOVER.margin))
    : 0;
  const bottom = anchor ? screen.height - anchor.y + POPOVER.offset : 0;
  const maxHeight = anchor ? Math.max(120, Math.min(POPOVER.maxHeight, anchor.y - POPOVER.offset - POPOVER.margin)) : 0;
  const maxWidth = Math.max(POPOVER.minWidth, Math.min(POPOVER.maxWidth, screen.width - left - POPOVER.margin));
  // Centered over the button, kept inside the window: a box as wide as the widest tooltip, the tooltip in its middle.
  const tipCentre = tip
    ? Math.max(
        TOOLTIP.maxWidth / 2 + POPOVER.margin,
        Math.min(tip.x + tip.width / 2, screen.width - TOOLTIP.maxWidth / 2 - POPOVER.margin),
      )
    : 0;

  return (
    <View {...{ onKeyDown: onEscape }}>
      <Pressable
        ref={trigger}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: anchor !== null }}
        aria-expanded={anchor !== null}
        onPress={open}
        onHoverIn={hoverIn}
        onHoverOut={stopHover}
        style={(state) => {
          const { pressed, hovered } = state as { pressed: boolean; hovered?: boolean };
          return {
            flexDirection: "row",
            alignItems: "center",
            gap: CONTROL.gap,
            minHeight: targetSize(CONTROL.minHeight),
            paddingHorizontal: CONTROL.paddingHorizontal,
            borderRadius: CONTROL.minHeight,
            backgroundColor: pressed || hovered || anchor ? colors.surface2 : "transparent",
            flexShrink: 1,
            minWidth: 0,
            maxWidth: CONTROL.maxWidth,
          };
        }}
      >
        <View style={{ flexShrink: 0 }}>
          <Icon name={icon} size={CONTROL.iconSize} color={colors.foregroundMuted} />
        </View>
        <Text numberOfLines={1} style={{ fontSize: CONTROL.fontSize, color: colors.foregroundMuted, flexShrink: 1 }}>
          {label}
        </Text>
        <View style={{ flexShrink: 0 }}>
          <Icon name="ChevronDown" size={CONTROL.chevronSize} color={colors.foregroundMuted} />
        </View>
      </Pressable>
      {tip && !anchor && title ? (
        <View
          pointerEvents="none"
          style={{
            position: FIXED,
            left: tipCentre - TOOLTIP.maxWidth / 2,
            bottom: screen.height - tip.y + TOOLTIP.offset,
            width: TOOLTIP.maxWidth,
            alignItems: "center",
            zIndex: 1000,
          }}
        >
          <View style={{ ...tooltipBox(colors), maxWidth: TOOLTIP.maxWidth }}>
            <Text style={{ fontSize: 12, color: colors.foreground }}>{title}</Text>
          </View>
        </View>
      ) : null}
      {anchor ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            aria-hidden
            tabIndex={-1}
            onPress={close}
            style={{ position: FIXED, top: 0, right: 0, bottom: 0, left: 0, zIndex: 999 }}
          />
          <View
            accessible
            accessibilityRole="menu"
            accessibilityLabel={title}
            style={{
              position: FIXED,
              left,
              bottom,
              zIndex: 1000,
              minWidth: POPOVER.minWidth,
              maxWidth,
              maxHeight,
              borderRadius: POPOVER.radius,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              boxShadow: popoverShadow(colors),
              overflow: "hidden",
            }}
          >
            <ScrollView style={{ maxHeight }} contentContainerStyle={{ padding: POPOVER.padding }}>
              <Menu {...host} context="agent" workspaceId="" agentId={agentId} close={close} />
            </ScrollView>
          </View>
        </>
      ) : null}
    </View>
  );
}
