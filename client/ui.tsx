import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon as HostIcon } from "@getpaseo/plugin/client/ui";
import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import { formatPercent } from "../shared/format";
import { MONO, NUMERALS, quotaColor, quotaPalette, tooltipBox } from "./colors";

type Theme = PluginHostProps["theme"];
export const Icon = memo(HostIcon);

export function targetSize(web: number) {
  return Platform.OS === "android" ? 48 : Platform.OS === "ios" ? 44 : web;
}

/** Visible keyboard focus ring (WCAG 2.4.7); spread when focused. */
export const focusRing = (focused: boolean, color: string) =>
  focused ? { outlineColor: color, outlineWidth: 2, outlineStyle: "solid" as const } : {};

/** Whether a focus came from the keyboard: a click focuses too, and shows its own effect. */
export const focusVisible = ({ target }: { target: unknown }) =>
  Platform.OS !== "web" || (target as { matches?(selector: string): boolean }).matches?.(":focus-visible") !== false;

type ButtonTone = "primary" | "secondary" | "danger" | "ghost";

/** Tooltip alignment. `end` keeps a right-hand control's tip out of the next card. */
type TooltipAlign = "start" | "center" | "end";

export const RADIUS = { field: 4, control: 4, card: 6, bar: 3, pill: 4 } as const;

/** Icon button glyph size; `iconEdge` lines the glyph, not its padding, up with the row's right edge. */
const GLYPH = 15;
export const iconEdge = () => ({ marginRight: (GLYPH - targetSize(30)) / 2 });

/** A dialog step's way back, above its fields. */
export const backRow = (theme: Theme, onPress: () => void, disabled?: boolean) => (
  <View style={ROW}>
    <Button
      theme={theme}
      size="small"
      icon="ChevronLeft"
      label="Back"
      tooltip="Choose a different way to connect"
      tooltipAlign="start"
      disabled={disabled}
      onPress={onPress}
    />
  </View>
);

/** Wrapping row of buttons. */
export const ROW = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;
/** `ROW` for a form's Cancel and primary buttons, on the right. */
export const ACTIONS = { ...ROW, justifyContent: "flex-end" } as const;

/** Plain-http base URL warning. */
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
      <View style={tooltipBox(theme.colors)}>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 16 }}>{text}</Text>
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

interface Held {
  pressed: boolean;
  hovered?: boolean;
}

/** What `Button` and `IconButton` share: states for assistive tech, a ring on keyboard focus, and a tooltip. */
function Control({
  theme,
  label,
  hint,
  tooltip,
  tooltipWidth,
  tooltipAlign,
  tooltipPlacement,
  disabled,
  busy,
  expanded,
  pressed,
  hitSlop,
  onPress,
  frame,
  style,
  children,
}: {
  theme: Theme;
  label: string;
  hint?: string;
  tooltip?: string;
  tooltipWidth?: number;
  tooltipAlign: TooltipAlign;
  tooltipPlacement: "top" | "bottom";
  disabled?: boolean;
  busy?: boolean;
  expanded?: boolean;
  pressed?: boolean;
  hitSlop?: number;
  onPress(): void;
  frame?: ViewStyle;
  style(state: Held, inactive: boolean): ViewStyle;
  children: ReactNode | ((state: Held) => ReactNode);
}) {
  const tip = useTooltip(tooltip);
  const [focused, setFocused] = useState(false);
  const inactive = Boolean(disabled || busy);
  return (
    <View style={{ position: "relative", zIndex: tip.visible ? 1000 : undefined, ...frame }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={hint}
        accessibilityState={{ disabled: inactive, busy: Boolean(busy), expanded, selected: pressed }}
        aria-pressed={pressed}
        disabled={inactive}
        hitSlop={hitSlop}
        onPress={onPress}
        onFocus={(event) => setFocused(focusVisible(event))}
        onBlur={() => setFocused(false)}
        {...tip.handlers}
        style={(state) => ({
          alignItems: "center",
          justifyContent: "center",
          borderRadius: RADIUS.control,
          ...focusRing(focused, theme.colors.accent),
          ...style(state, inactive),
        })}
      >
        {children}
      </Pressable>
      {tip.visible && tooltip ? (
        <TooltipBubble
          theme={theme}
          text={tooltip}
          width={tooltipWidth}
          placement={tooltipPlacement}
          align={tooltipAlign}
        />
      ) : null}
    </View>
  );
}

export function Button({
  theme,
  label,
  icon,
  tone = "secondary",
  size = "regular",
  busy,
  accessibilityLabel,
  accessibilityHint,
  tooltipAlign = "center",
  tooltipPlacement = "top",
  ...control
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
  return (
    <Control
      {...control}
      theme={theme}
      label={accessibilityLabel ?? label}
      hint={accessibilityHint ?? control.tooltip}
      tooltipAlign={tooltipAlign}
      tooltipPlacement={tooltipPlacement}
      busy={busy}
      frame={menu ? { width: "50%" } : undefined}
      style={(state, inactive) => ({
        flexDirection: "row",
        justifyContent: menu ? "flex-start" : "center",
        minHeight: targetSize(menu ? 32 : small ? 30 : 36),
        gap: small ? 5 : 6,
        paddingHorizontal: menu ? 6 : small ? 10 : 12,
        paddingVertical: small ? 5 : 8,
        borderWidth: menu ? 0 : 1,
        borderColor: palette.border,
        backgroundColor: menu && !state.pressed && !state.hovered ? "transparent" : palette.background,
        opacity: inactive ? 0.55 : state.pressed ? 0.8 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={palette.foreground} />
      ) : icon ? (
        // A View keeps its size beside a wrapped label; a bare icon shrinks.
        <View>
          <Icon name={icon} size={small ? 13 : 15} color={palette.foreground} />
        </View>
      ) : null}
      <Text style={{ color: palette.foreground, flexShrink: 1, fontSize: small ? 12 : 13, fontWeight: "600" }}>
        {label}
      </Text>
    </Control>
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
  busy,
  tooltip,
  tooltipAlign = "end",
  tooltipPlacement = "top",
  ...control
}: IconButtonProps) {
  const colors = theme.colors;
  const size = targetSize(30);
  return (
    <Control
      {...control}
      theme={theme}
      label={label}
      hint={tooltip}
      tooltip={tooltip ?? label}
      tooltipWidth={176}
      tooltipAlign={tooltipAlign}
      tooltipPlacement={tooltipPlacement}
      busy={busy}
      hitSlop={4}
      style={({ pressed, hovered }, inactive) => ({
        width: size,
        height: size,
        backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
        opacity: inactive ? 0.45 : 1,
      })}
    >
      {({ pressed, hovered }) =>
        busy ? (
          <ActivityIndicator size="small" color={colors.foregroundMuted} />
        ) : (
          // A hovered glyph swapped out mid-press would keep the browser from ending the hover.
          <View pointerEvents="none">
            <Icon
              name={icon}
              size={GLYPH}
              color={tone === "danger" && (pressed || hovered) ? colors.statusDanger : colors.foregroundMuted}
            />
          </View>
        )
      }
    </Control>
  );
});

const BADGE_COLOR = {
  inverse: "foreground",
  strong: "foreground",
  muted: "foregroundMuted",
  success: "statusSuccess",
} as const;

export const Badge = memo(function Badge({
  theme,
  label,
  icon,
  tone = "muted",
}: {
  theme: Theme;
  label: string;
  icon?: string;
  tone?: keyof typeof BADGE_COLOR | "warning" | "danger";
}) {
  const colors = theme.colors;
  const text = useText(theme);
  const inverse = tone === "inverse";
  const color = tone === "warning" || tone === "danger" ? text[tone].color : colors[BADGE_COLOR[tone]];
  const ink = inverse ? colors.surface0 : color;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: RADIUS.pill,
        borderWidth: 1,
        borderColor: inverse ? color : colors.border,
        backgroundColor: inverse ? color : colors.surface2,
      }}
    >
      {icon ? <Icon name={icon} size={12} color={ink} /> : null}
      <Text style={{ color: ink, fontSize: 12, lineHeight: 16, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
    </View>
  );
});

/** A rounded track of fills from its left end, widest first. */
export function Track({
  theme,
  fills,
}: {
  theme: Theme;
  fills: ReadonlyArray<readonly [percent: number, color: string, opacity: number]>;
}) {
  return (
    <View style={{ height: 6, borderRadius: RADIUS.bar, overflow: "hidden" }}>
      {[[100, theme.colors.foregroundMuted, 0.18] as const, ...fills].map(([percent, color, opacity]) => (
        <View
          key={opacity}
          style={{
            position: "absolute",
            height: 6,
            borderRadius: RADIUS.bar,
            width: `${Math.min(100, percent)}%`,
            backgroundColor: color,
            opacity,
          }}
        />
      ))}
    </View>
  );
}

export const UsageBar = memo(function UsageBar({
  theme,
  muted,
  label,
  usedPercent,
  elapsed,
  reset,
  ceiling,
  windowId,
  onCeiling,
}: {
  muted?: boolean;
  theme: Theme;
  label: string;
  usedPercent: number;
  /** How much of the window has gone by, cut out of the track: a fill past it is ahead of pace. */
  elapsed: number | null;
  reset: string | null;
  ceiling: number;
  windowId: string;
  onCeiling(windowId: string, percent: number): Promise<void>;
}) {
  const pending = useRef<number | null>(null);
  const colors = theme.colors;
  const percent = Math.min(100, Math.max(0, usedPercent));
  const used = formatPercent(percent);
  const fill = muted ? colors.foregroundMuted : quotaColor(quotaPalette(colors.surface1), percent, colors.foreground);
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
  const held = max < 100 || draft !== null;
  const card = muted ? colors.surface2 : colors.surface1;
  const passed = elapsed ? `${elapsed}% of this window has passed (the gap in the bar)` : "";
  const small = { fontSize: 12, lineHeight: 16, fontVariant: NUMERALS };
  return (
    <View>
      <Hint theme={theme} text={passed}>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Text style={{ ...small, flex: 1, color: colors.foregroundMuted }}>
            <Text style={{ color: colors.foreground }}>{label}</Text>
            {reset ? ` · resets ${reset}` : ""}
          </Text>
          {held ? <Text style={{ ...small, color: colors.foreground }}>Max {max}%</Text> : null}
          <Text accessibilityLabel={`${used} used. ${passed}`} style={{ ...small, color: fill, fontWeight: "700" }}>
            {used}
          </Text>
        </View>
      </Hint>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={`${label} quota maximum, ${used} used`}
        accessibilityValue={{ min: 1, max: 100, now: max, text: `${max}%` }}
        aria-valuemin={1}
        aria-valuemax={100}
        aria-valuenow={max}
        aria-valuetext={`${max}%`}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(event) => {
          const step = event.nativeEvent.actionName === "increment" ? 1 : -1;
          void save(Math.min(100, Math.max(1, max + step)));
        }}
        onFocus={(event) => setFocused(focusVisible(event))}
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
          minHeight: targetSize(24),
          justifyContent: "center",
          borderRadius: RADIUS.control,
          ...focusRing(focused, colors.accent),
        }}
      >
        <View pointerEvents="none">
          <Track theme={theme} fills={[[percent, fill, 1]]} />
          {elapsed ? (
            <View
              style={{
                position: "absolute",
                left: `${elapsed}%`,
                marginLeft: -1,
                width: 2,
                height: 6,
                backgroundColor: card,
              }}
            />
          ) : null}
          {/* The thumb travels inside the track, so its ends line up with the card's text. */}
          <View style={{ position: "absolute", left: 0, right: 6, top: -6 }}>
            <View
              style={{
                position: "absolute",
                left: `${max}%`,
                marginLeft: -2,
                width: 10,
                height: 18,
                borderRadius: RADIUS.field,
                borderWidth: 2,
                borderColor: card,
                backgroundColor: held || focused ? colors.foreground : colors.foregroundMuted,
              }}
            />
          </View>
        </View>
      </View>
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

/** An icon beside setup notes, with an optional button at the row's right edge. */
export function Note({
  theme,
  icon,
  color = theme.colors.foregroundMuted,
  action,
  children,
}: {
  theme: Theme;
  icon: string;
  color?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <Icon name={icon} size={GLYPH} color={color} />
      <View style={{ flex: 1, gap: 4 }}>{children}</View>
      {action ? <View style={{ ...iconEdge(), marginTop: -7 }}>{action}</View> : null}
    </View>
  );
}

/** Inline error or warning text announced to assistive tech (the `alert` role). */
export function AlertText({
  theme,
  tone = "danger",
  selectable,
  small,
  children,
}: {
  theme: Theme;
  tone?: "danger" | "warning";
  selectable?: boolean;
  /** Sized for an account card's lines. */
  small?: boolean;
  children: ReactNode;
}) {
  const text = useText(theme);
  return (
    <Text
      selectable={selectable}
      accessibilityRole="alert"
      style={small ? [text.small, { color: text[tone].color }] : text[tone]}
    >
      {children}
    </Text>
  );
}

/** On the web, keeps a paragraph's last line from being one word. Text inside inherits it. */
export const PRETTY = Platform.OS === "web" ? ({ textWrapStyle: "pretty" } as ViewStyle) : null;

export function useText(theme: Theme) {
  return useMemo(() => {
    const c = theme.colors;
    const palette = quotaPalette(c.surface1);
    return {
      title: { color: c.foreground, fontSize: 22, lineHeight: 28, fontWeight: "700" as const },
      heading: { color: c.foreground, fontSize: 15, lineHeight: 20, fontWeight: "600" as const },
      body: { color: c.foreground, fontSize: 14, lineHeight: 19, ...PRETTY },
      strong: { color: c.foreground, fontSize: 14, lineHeight: 19, fontWeight: "600" as const },
      muted: { color: c.foregroundMuted, fontSize: 13, lineHeight: 18, ...PRETTY },
      small: { color: c.foregroundMuted, fontSize: 12, lineHeight: 16, ...PRETTY },
      code: { color: c.foreground, fontFamily: MONO, fontSize: 12, lineHeight: 16 },
      danger: { color: palette?.critical ?? c.statusDanger, fontSize: 13, lineHeight: 18, ...PRETTY },
      warning: { color: palette?.warn ?? c.statusWarning, fontSize: 13, lineHeight: 18 },
      mono: {
        color: c.foreground,
        fontFamily: MONO,
        fontSize: 20,
        lineHeight: 26,
        fontWeight: "700" as const,
        letterSpacing: 0,
      },
    };
  }, [theme]);
}
