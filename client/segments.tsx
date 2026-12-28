import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { focusRing, focusVisible, RADIUS, targetSize } from "./ui";

const STEP: Partial<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * Draws one row of choices with a single one picked. On web the arrow keys, Home and End move and pick, as in the
 * ARIA tab and radio patterns.
 */
export function useSegments({ colors }: PluginHostProps["theme"]) {
  const refs = useRef<(View | null)[]>([]);
  const [focused, setFocused] = useState<number | null>(null);
  return <Value extends string>({
    role,
    label,
    options,
    value,
    disabled,
    onChange,
  }: {
    role: "tab" | "radio";
    label: string;
    options: readonly { value: Value; label: string }[];
    value: Value;
    disabled?: boolean;
    onChange(value: NoInfer<Value>): void;
  }) => {
    const tabs = role === "tab";
    const pick = (index: number) => {
      const option = options[index];
      if (option) onChange(option.value);
    };
    return (
      <View
        accessibilityRole={tabs ? "tablist" : "radiogroup"}
        accessibilityLabel={label}
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 2,
          padding: 2,
          borderRadius: RADIUS.card,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          opacity: disabled ? 0.55 : 1,
        }}
      >
        {options.map((option, index) => {
          const picked = option.value === value;
          return (
            <Pressable
              key={option.value}
              accessibilityRole={role}
              accessibilityLabel={option.label}
              accessibilityState={tabs ? { selected: picked } : { checked: picked }}
              {...(tabs ? { "aria-selected": picked } : { "aria-checked": picked })}
              disabled={disabled}
              {...(Platform.OS === "web"
                ? {
                    ref: (node: View | null) => {
                      refs.current[index] = node;
                    },
                    tabIndex: picked ? 0 : -1,
                    onKeyDown: (event: { key: string; preventDefault(): void }) => {
                      const count = options.length;
                      const step = STEP[event.key];
                      const next = step
                        ? (index + step + count) % count
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? count - 1
                            : event.key === " " || event.key === "Enter"
                              ? index
                              : null;
                      if (next === null || disabled) return;
                      event.preventDefault();
                      pick(next);
                      refs.current[next]?.focus();
                    },
                  }
                : {})}
              onPress={() => pick(index)}
              onFocus={(event) => setFocused(focusVisible(event) ? index : null)}
              onBlur={() => setFocused(null)}
              style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                flexGrow: 1,
                flexBasis: tabs ? 0 : "auto",
                minHeight: targetSize(30),
                paddingHorizontal: 10,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: RADIUS.control,
                borderWidth: 1,
                borderColor: picked ? colors.border : "transparent",
                backgroundColor: picked || pressed || hovered ? colors.surface2 : "transparent",
                ...focusRing(focused === index, colors.accent),
              })}
            >
              <Text
                style={{
                  color: picked ? colors.foreground : colors.foregroundMuted,
                  fontSize: 13,
                  lineHeight: 18,
                  fontWeight: "600",
                }}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  };
}
