import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon as HostIcon } from "@getpaseo/plugin/client/ui";
import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import { formatPercent } from "../shared/format";
import { MONO, quotaColor, quotaPalette } from "./colors";

type Theme = PluginHostProps["theme"];
export const Icon = memo(HostIcon);

export function targetSize(web: number) {
  return Platform.OS === "android" ? 48 : Platform.OS === "ios" ? 44 : web;
}

/** Visible keyboard focus ring (WCAG 2.4.7); spread when focused. */
export const focusRing = (focused: boolean, color: string) =>
  focused ? { outlineColor: color, outlineWidth: 2, outlineStyle: "solid" as const } : {};

type ButtonTone = "primary" | "secondary" | "danger" | "ghost";

/** Tooltip alignment. `end` keeps a right-hand control's tip out of the next card. */
type TooltipAlign = "start" | "center" | "end";

export const RADIUS = { field: 4, control: 4, card: 6, bar: 0, pill: 4 } as const;

/** Right-aligned wrap row for a form's Cancel/primary buttons; one copy serves every modal. */
export const ACTIONS = { flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" } as const;

/** Cancel-button tips shared by the add/edit-account forms. */
export const CANCEL_TIP = "Close without adding an account";
export const KEEP_TIP = "Keep the current settings";

/** Plain-http base-URL warning, shown beside the field in the API and Pi forms. */
export const INSECURE_HTTP_HINT =
  "Over http:// the key travels unencrypted. Use https:// unless the gateway is on a network you trust.";

/** True for a plain-http base URL off this machine (localhost/link-local forms exempt). */
export function insecureHttpUrl(baseUrl: string): boolean {
  const url = baseUrl.trim();
  return /^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.[\d.]+|\[::1\])(?=[:/]|$)/i.test(url);
}

const TOOLTIP_HOVER_MS = 350;
const TOOLTIP_TOUCH_MS = 1_800;
const TOOLTIP_WIDTH = 240;

/** Hover (desktop, web) or long-press (touch) shows a short hint; pressing hides it. */
function useTooltip(text: string | undefined) {
  const [visible, setVisible] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  const show = useCallback(
    (delay: number, hideAfter?: number) => {
      clear();
      timer.current = setTimeout(() => {
        setVisible(true);
        if (hideAfter) timer.current = setTimeout(() => setVisible(false), hideAfter);
      }, delay);
    },
    [clear],
  );
  const hide = useCallback(() => {
    clear();
    setVisible(false);
  }, [clear]);
  if (!text) return { visible: false, handlers: {} };
  return {
    visible,
    handlers: {
      onHoverIn: () => show(TOOLTIP_HOVER_MS),
      onHoverOut: hide,
      onPressIn: hide,
      onLongPress: () => show(0, TOOLTIP_TOUCH_MS),
    },
  };
}

function TooltipBubble({
  theme,
  text,
  placement,
  width = TOOLTIP_WIDTH,
  align,
}: {
  theme: Theme;
  text: string;
  placement: "top" | "bottom";
  width?: number;
  align: TooltipAlign;
}) {
  const vertical =
    placement === "top" ? { bottom: "100%" as const, marginBottom: 6 } : { top: "100%" as const, marginTop: 6 };
  const horizontal =
    align === "end"
      ? { right: 0, alignItems: "flex-end" as const }
      : align === "start"
        ? { left: 0, alignItems: "flex-start" as const }
        : { left: "50%" as const, marginLeft: -width / 2, alignItems: "center" as const };
  return (
    <View pointerEvents="none" style={{ position: "absolute", width, zIndex: 1000, ...vertical, ...horizontal }}>
      <View
        style={{
          paddingHorizontal: 8,
          paddingVertical: 5,
          borderRadius: RADIUS.field,
          backgroundColor: theme.colors.foreground,
        }}
      >
        <Text style={{ color: theme.colors.surface0, fontSize: 12, lineHeight: 16 }}>{text}</Text>
      </View>
    </View>
  );
}

/** A hover tip over any content (a long press shows it on touch), for what a bar can't say. */
export function Hint({
  theme,
  text,
  align = "center",
  children,
}: {
  theme: Theme;
  text: string;
  align?: TooltipAlign;
  children: ReactNode;
}) {
  const tip = useTooltip(text);
  return (
    <Pressable
      accessible={false}
      {...tip.handlers}
      style={{ position: "relative", zIndex: tip.visible ? 1000 : undefined }}
    >
      {children}
      {tip.visible ? <TooltipBubble theme={theme} text={text} placement="top" align={align} /> : null}
    </Pressable>
  );
}

export function Button({
  theme,
  label,
  icon,
  tone = "secondary",
  size = "regular",
  onPress,
  disabled,
  busy,
  accessibilityLabel,
  accessibilityHint,
  tooltip,
  tooltipAlign = "center",
  tooltipPlacement = "top",
  expanded,
  pressed,
}: {
  theme: Theme;
  label: string;
  icon?: string;
  tone?: ButtonTone;
  /** `small` fits a card's footer. */
  size?: "regular" | "small" | "menu";
  onPress(): void;
  disabled?: boolean;
  busy?: boolean;
  /** Disclosure toggle: exposes whether the region it opens is showing (WCAG 4.1.2). */
  expanded?: boolean;
  /** Toggle button: on/off state screen readers need (WCAG 4.1.2). */
  pressed?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** A short explanation shown on hover or long-press. */
  tooltip?: string;
  tooltipAlign?: TooltipAlign;
  tooltipPlacement?: "top" | "bottom";
}) {
  const menu = size === "menu";
  const small = size !== "regular";
  const tip = useTooltip(tooltip);
  const colors = theme.colors;
  const palette =
    tone === "primary"
      ? { background: colors.accent, foreground: colors.accentForeground, border: colors.accent }
      : tone === "ghost"
        ? { background: "transparent", foreground: colors.foregroundMuted, border: "transparent" }
        : {
            background: colors.surface2,
            foreground: tone === "danger" ? colors.statusDanger : colors.foreground,
            border: colors.border,
          };
  const inactive = disabled || busy;
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ position: "relative", zIndex: tip.visible ? 1000 : undefined, ...(menu && { width: "50%" }) }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityHint={accessibilityHint ?? tooltip}
        accessibilityState={{
          disabled: Boolean(inactive),
          busy: Boolean(busy),
          expanded,
          selected: pressed !== undefined ? pressed : undefined,
        }}
        aria-pressed={pressed !== undefined ? pressed : undefined}
        disabled={inactive}
        onPress={onPress}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        {...tip.handlers}
        style={({ pressed: isPressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: menu ? "flex-start" : "center",
          minHeight: targetSize(menu ? 40 : small ? 30 : 36),
          gap: small ? 5 : 6,
          paddingHorizontal: menu ? 6 : small ? 10 : 12,
          paddingVertical: small ? 5 : 8,
          borderRadius: RADIUS.control,
          borderWidth: menu ? 0 : 1,
          borderColor: palette.border,
          ...focusRing(focused, colors.accent),
          backgroundColor: menu && !isPressed && !hovered ? "transparent" : palette.background,
          opacity: inactive ? 0.55 : isPressed ? 0.8 : 1,
        })}
      >
        {busy ? (
          <ActivityIndicator size="small" color={palette.foreground} />
        ) : icon ? (
          <Icon name={icon} size={small ? 13 : 15} color={palette.foreground} />
        ) : null}
        <Text style={{ color: palette.foreground, flexShrink: 1, fontSize: small ? 12 : 13, fontWeight: "600" }}>
          {label}
        </Text>
      </Pressable>
      {tip.visible && tooltip ? (
        <TooltipBubble theme={theme} text={tooltip} placement={tooltipPlacement} align={tooltipAlign} />
      ) : null}
    </View>
  );
}

type IconButtonProps = {
  theme: Theme;
  icon: string;
  label: string;
  tone?: "default" | "danger";
  onPress(): void;
  disabled?: boolean;
  busy?: boolean;
  /** Disclosure toggle: exposes whether the region it opens is showing (WCAG 4.1.2). */
  expanded?: boolean;
  /** Toggle (e.g. Fast): on/off state screen readers need (WCAG 4.1.2). */
  pressed?: boolean;
  /** Shown on hover or long-press; an icon alone never says enough, so it falls back to `label`. */
  tooltip?: string;
  tooltipAlign?: TooltipAlign;
  tooltipPlacement?: "top" | "bottom";
};

// Polls replace action closures even when the button looks identical.
export function IconButton({ onPress, ...props }: IconButtonProps) {
  const press = useRef(onPress);
  useLayoutEffect(() => {
    press.current = onPress;
  }, [onPress]);
  const invoke = useCallback(() => press.current(), []);
  return <IconControl {...props} onPress={invoke} />;
}

const IconControl = memo(function IconControl({
  theme,
  icon,
  label,
  tone = "default",
  onPress,
  disabled,
  busy,
  expanded,
  pressed,
  tooltip,
  tooltipAlign = "end",
  tooltipPlacement = "top",
}: IconButtonProps) {
  const colors = theme.colors;
  const inactive = disabled || busy;
  const hint = tooltip ?? label;
  const tip = useTooltip(hint);
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ position: "relative", zIndex: tip.visible ? 1000 : undefined }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={tooltip}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        accessibilityState={{
          disabled: Boolean(inactive),
          busy: Boolean(busy),
          expanded,
          selected: pressed,
        }}
        aria-pressed={pressed}
        disabled={inactive}
        onPress={onPress}
        hitSlop={4}
        {...tip.handlers}
        style={(state) => {
          const active = state.pressed || (state as { hovered?: boolean }).hovered;
          return {
            width: targetSize(30),
            height: targetSize(30),
            minWidth: Platform.OS === "web" ? undefined : 44,
            minHeight: Platform.OS === "web" ? undefined : 44,
            borderRadius: RADIUS.control,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: active ? colors.surface2 : "transparent",
            ...focusRing(focused, colors.accent),
            opacity: inactive ? 0.45 : 1,
          };
        }}
      >
        {({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) =>
          busy ? (
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
          ) : (
            <Icon
              name={icon}
              size={15}
              color={tone === "danger" && (pressed || hovered) ? colors.statusDanger : colors.foregroundMuted}
            />
          )
        }
      </Pressable>
      {tip.visible ? (
        <TooltipBubble theme={theme} text={hint} width={176} placement={tooltipPlacement} align={tooltipAlign} />
      ) : null}
    </View>
  );
});

const BADGE_COLOR = {
  inverse: "foreground",
  muted: "foregroundMuted",
  accent: "accent",
  success: "statusSuccess",
  warning: "statusWarning",
  danger: "statusDanger",
} as const;

export const Badge = memo(function Badge({
  theme,
  label,
  tone = "muted",
}: {
  theme: Theme;
  label: string;
  tone?: keyof typeof BADGE_COLOR;
}) {
  const colors = theme.colors;
  const color = colors[BADGE_COLOR[tone]];
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: RADIUS.pill,
        borderWidth: 1,
        borderColor: tone === "muted" ? colors.border : color,
        backgroundColor: tone === "inverse" ? color : undefined,
      }}
    >
      <Text
        style={{ color: tone === "inverse" ? colors.surface0 : color, fontSize: 12, lineHeight: 16, fontWeight: "600" }}
      >
        {label}
      </Text>
    </View>
  );
});

export const UsageBar = memo(function UsageBar({
  theme,
  muted,
  compact,
  label,
  usedPercent,
  reset,
  ceiling,
  windowId,
  onCeiling,
}: {
  muted?: boolean;
  theme: Theme;
  label: string;
  usedPercent: number;
  compact?: boolean;
  reset: string | null;
  ceiling: number;
  windowId: string;
  onCeiling(windowId: string, percent: number): Promise<void>;
}) {
  const pending = useRef<number | null>(null);
  const colors = theme.colors;
  const percent = Math.min(100, Math.max(0, usedPercent));
  const used = formatPercent(percent);
  const fill = quotaColor(quotaPalette(colors.surface1), percent, colors.foreground);
  const [draft, setDraft] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const trackWidth = useRef(0);
  const drag = useRef<{ offset: number; x: number; released: boolean } | null>(null);
  const max = draft ?? ceiling;
  const save = async (value: number) => {
    drag.current = null;
    if (pending.current !== null) {
      pending.current = value;
      setDraft(value);
      return;
    }
    if (value === ceiling) return setDraft(null);
    pending.current = value;
    setDraft(value);
    try {
      // Serialize writes and keep only the latest key repeat while the host replies.
      do {
        value = pending.current;
        await onCeiling(windowId, value);
      } while (pending.current !== value);
    } finally {
      pending.current = null;
      setDraft(null);
    }
  };
  // A tap can finish before the first layout. Keep its position until the width arrives.
  const updateDrag = () => {
    const point = drag.current;
    if (!point || !trackWidth.current) return;
    const value = Math.round(Math.min(100, Math.max(1, (point.x / trackWidth.current) * 100)));
    if (point.released) void save(value);
    else setDraft(value);
  };
  const value = (
    <Text
      accessibilityLabel={`${used} used`}
      style={{
        color: fill,
        fontFamily: MONO,
        fontSize: 12,
        minWidth: 34,
        textAlign: "right",
        fontWeight: "700",
        flexShrink: 0,
      }}
    >
      {used}
      {used.endsWith("%") ? null : "%"}
    </Text>
  );
  const resetText = reset ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Resets {reset}</Text> : null;
  const maximum =
    max < 100 || draft !== null || !reset ? (
      <Text style={{ color: colors.foreground, fontFamily: MONO, fontSize: 12, fontWeight: "600" }}>Max {max}%</Text>
    ) : null;
  return (
    <View style={compact ? {} : { flexDirection: "row", alignItems: "center", gap: 7 }}>
      {compact ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexGrow: 1 }}>{label}</Text>
          {value}
          {maximum}
          {resetText}
        </View>
      ) : (
        <>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, width: 48 }}>{label.replace(" · ", "\n")}</Text>
          {value}
        </>
      )}
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={`${label} quota maximum, ${used} used`}
        accessibilityValue={{ min: 1, max: 100, now: max, text: `${max}% of ${used} used` }}
        aria-valuemin={1}
        aria-valuemax={100}
        aria-valuenow={max}
        aria-valuetext={`${max}%`}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(event) => {
          const step = event.nativeEvent.actionName === "increment" ? 1 : -1;
          void save(Math.min(100, Math.max(1, max + step)));
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        {...(Platform.OS === "web"
          ? {
              tabIndex: 0,
              onKeyDown: (event: { key: string; preventDefault(): void }) => {
                let next: number;
                switch (event.key) {
                  case "ArrowLeft":
                  case "ArrowDown":
                    next = Math.max(1, max - 1);
                    break;
                  case "ArrowRight":
                  case "ArrowUp":
                    next = Math.min(100, max + 1);
                    break;
                  case "PageDown":
                    next = Math.max(1, max - 10);
                    break;
                  case "PageUp":
                    next = Math.min(100, max + 10);
                    break;
                  case "Home":
                    next = 1;
                    break;
                  case "End":
                    next = 100;
                    break;
                  default:
                    return;
                }
                event.preventDefault();
                void save(next);
              },
            }
          : {})}
        onLayout={(event) => {
          trackWidth.current = event.nativeEvent.layout.width;
          updateDrag();
        }}
        onStartShouldSetResponder={() => pending.current === null}
        onResponderGrant={({ nativeEvent }) => {
          const x = nativeEvent.locationX;
          drag.current = { offset: nativeEvent.pageX - x, x, released: false };
          updateDrag();
        }}
        onResponderMove={({ nativeEvent }) => {
          if (!drag.current) return;
          drag.current.x = nativeEvent.pageX - drag.current.offset;
          updateDrag();
        }}
        onResponderRelease={() => {
          if (!drag.current) return;
          drag.current.released = true;
          updateDrag();
        }}
        onResponderTerminate={() => {
          drag.current = null;
          setDraft(null);
        }}
        style={{
          flex: compact ? undefined : 1,
          minWidth: 0,
          minHeight: targetSize(32),
          justifyContent: "center",
          borderRadius: RADIUS.control,
          ...focusRing(focused, colors.accent),
        }}
      >
        <View
          pointerEvents="none"
          style={{ height: 4, borderRadius: RADIUS.bar, backgroundColor: muted ? colors.surface1 : colors.surface2 }}
        >
          <View style={{ width: `${percent}%`, height: 4, borderRadius: RADIUS.bar, backgroundColor: fill }} />
        </View>
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: `${max}%`,
            top: "50%",
            marginLeft: -4,
            marginTop: -9,
            width: 8,
            height: 18,
            borderRadius: RADIUS.field,
            backgroundColor: colors.foreground,
            borderWidth: 1,
            borderColor: colors.surface1,
          }}
        />
      </View>
      {!compact ? (
        <View style={{ minWidth: 98, alignItems: "flex-end", gap: 1 }}>
          {resetText}
          {maximum}
        </View>
      ) : null}
    </View>
  );
});

export function Card({
  theme,
  children,
  fill,
  muted,
}: {
  theme: Theme;
  children: ReactNode;
  fill?: boolean;
  muted?: boolean;
}) {
  return (
    <View
      style={{
        ...(fill ? { minWidth: 0, flexGrow: 1 } : null),
        padding: fill ? 12 : 16,
        paddingBottom: fill ? 8 : 16,
        gap: fill ? 8 : 12,
        borderRadius: RADIUS.card,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: muted ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      {children}
    </View>
  );
}

/** A form error, announced to assistive tech; renders nothing without one. */
export function ErrorText({ theme, error }: { theme: Theme; error: string | null }) {
  const text = useText(theme);
  return error ? (
    <View accessibilityLiveRegion="assertive">
      <Text accessibilityRole="alert" style={text.danger}>
        {error}
      </Text>
    </View>
  ) : null;
}

/** Inline error or warning text announced to assistive tech (the `alert` role). */
export function AlertText({
  theme,
  tone = "danger",
  selectable,
  style,
  children,
}: {
  theme: Theme;
  tone?: "danger" | "warning";
  selectable?: boolean;
  style?: object;
  children: ReactNode;
}) {
  const text = useText(theme);
  return (
    <Text
      selectable={selectable}
      accessibilityRole="alert"
      style={[tone === "danger" ? text.danger : text.warning, style]}
    >
      {children}
    </Text>
  );
}

export function useText(theme: Theme) {
  return useMemo(() => {
    const palette = quotaPalette(theme.colors.surface1);
    return {
      title: { color: theme.colors.foreground, fontSize: 22, lineHeight: 28, fontWeight: "700" as const },
      heading: { color: theme.colors.foreground, fontSize: 15, lineHeight: 20, fontWeight: "600" as const },
      body: { color: theme.colors.foreground, fontSize: 14, lineHeight: 19 },
      strong: { color: theme.colors.foreground, fontSize: 14, lineHeight: 19, fontWeight: "600" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 18 },
      small: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16 },
      danger: { color: palette?.critical ?? theme.colors.statusDanger, fontSize: 13, lineHeight: 18 },
      warning: { color: palette?.warn ?? theme.colors.statusWarning, fontSize: 13, lineHeight: 18 },
      mono: {
        color: theme.colors.foreground,
        fontFamily: MONO,
        fontSize: 20,
        lineHeight: 26,
        fontWeight: "700" as const,
        letterSpacing: 0,
      },
    };
  }, [theme]);
}
