import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { StateView } from "../../shared/model";
import { useMinute } from "../minute";
import { describe, useStore, VISIBLE_POLL_MS, type ZeroSubStore } from "../store";
import { RADIUS, targetSize } from "../ui";

/** Around the menu, as in Paseo's own. With `ITEM_PADDING`, entries and confirmations line up with a phone sheet's title. */
export const MENU_PADDING = 4;
const ITEM_PADDING = 8;

/** One entry of an agent's account menu, as `contributePills` builds it. */
export type MenuEntry =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      title: string;
      /** A separate line under the title. */
      detail?: string | null;
      icon: string;
      disabled?: boolean;
      /** The agent's account: checked and readable, though there is nothing to press. */
      current?: boolean;
      behavior:
        | { kind: "action"; onPress(): void | Promise<void> }
        | { kind: "popover"; Content: ComponentType<PluginButtonContentProps> };
    };

/** Keeps the focus in the menu when a confirmation replaces the pressed entry, so Escape still closes it. */
const takeFocus = (page: View | null) => {
  if (Platform.OS === "web") page?.focus();
};

/** Agent account menu; reads the store on render, actions toast errors. */
export function accountMenu(
  store: ZeroSubStore,
  entriesOf: (state: StateView) => readonly MenuEntry[],
): ComponentType<PluginButtonContentProps> {
  // biome-ignore lint/correctness/noComponentHookFactories: The host mounts a stable menu component for each pill.
  return function AccountMenu(props: PluginButtonContentProps) {
    const { theme, close } = props;
    const colors = theme.colors;
    const toast = useToast();
    const { state } = useStore(store);
    useMinute();
    useEffect(() => store.watch(VISIBLE_POLL_MS), []);
    // The confirmation open in the menu's place: kept as it opened, so it keeps what's typed or under way.
    const [page, setPage] = useState<ComponentType<PluginButtonContentProps> | null>(null);
    const itemRefs = useRef<(View | null)[]>([]).current;
    if (page) {
      const Page = page;
      return (
        <View ref={takeFocus} tabIndex={-1} style={{ padding: ITEM_PADDING, outlineWidth: 0 }}>
          <Page {...props} />
        </View>
      );
    }
    const entries = state ? entriesOf(state) : [];
    // Escape closes the menu (WCAG 2.1.1). Arrow keys move between items (2.1.1, ARIA menu pattern):
    // each pressable owns focus on web, so Tab already walks them; arrows jump to the next/previous
    // actionable item (separators are not focusable). Home/End jump to first/last.
    const focusable = entries.flatMap((entry, index) => (entry.kind === "item" && !entry.disabled ? [index] : []));
    const focusEntry = (index: number) => {
      if (!focusable.length) return;
      const wrapped = ((index % focusable.length) + focusable.length) % focusable.length;
      itemRefs[focusable[wrapped] ?? 0]?.focus();
    };
    const onEscape = (event: { key: string; preventDefault(): void }) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    const onArrow = (index: number) => (event: { key: string; preventDefault(): void }) => {
      const position = focusable.indexOf(index);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusEntry(position + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        focusEntry(position - 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        focusEntry(0);
      } else if (event.key === "End") {
        event.preventDefault();
        focusEntry(focusable.length - 1);
      } else if (event.key === "Escape") onEscape(event);
    };
    return (
      <View accessibilityRole="menu" {...(Platform.OS === "web" ? { onKeyDown: onEscape } : {})} style={{ gap: 2 }}>
        {entries.map((entry, index) => {
          if (entry.kind === "separator") {
            return <View key={entry.id} style={{ height: 1, marginVertical: 4, backgroundColor: colors.border }} />;
          }
          const { behavior } = entry;
          const press = () => {
            if (behavior.kind === "popover") {
              setPage(() => behavior.Content);
              return;
            }
            close();
            void Promise.resolve()
              .then(behavior.onPress)
              .catch((error: unknown) => toast.error(describe(error)));
          };
          return (
            <Pressable
              key={entry.id}
              accessibilityRole="menuitem"
              accessibilityLabel={entry.detail ? `${entry.title}, ${entry.detail}` : entry.title}
              accessibilityState={{ disabled: Boolean(entry.disabled), checked: entry.current }}
              disabled={entry.disabled}
              {...(Platform.OS === "web"
                ? {
                    ref: (node: View | null) => {
                      itemRefs[index] = node;
                    },
                    onKeyDown: onArrow(index),
                  }
                : {})}
              onPress={press}
              style={(pressable) => ({
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 10,
                paddingHorizontal: ITEM_PADDING,
                paddingVertical: 6,
                minHeight: targetSize(32),
                borderRadius: RADIUS.card,
                backgroundColor:
                  !entry.disabled && (pressable.pressed || (pressable as { hovered?: boolean }).hovered)
                    ? colors.border
                    : "transparent",
                opacity: entry.disabled && !entry.current ? 0.5 : 1,
              })}
            >
              <View style={{ paddingTop: 2 }}>
                <Icon name={entry.icon} size={16} color={entry.current ? colors.foreground : colors.foregroundMuted} />
              </View>
              <View style={{ flexShrink: 1, minWidth: 0, gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: 14, lineHeight: 20 }}>{entry.title}</Text>
                {entry.detail ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16 }}>{entry.detail}</Text>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
    );
  };
}
