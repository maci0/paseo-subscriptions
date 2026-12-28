import { useRef, useState } from "react";
import {
  Animated,
  type GestureResponderEvent,
  type LayoutRectangle,
  Platform,
  View,
  type ViewStyle,
} from "react-native";
import type { AccountView } from "../../shared/model";
import { focusRing, focusVisible, Icon, RADIUS, targetSize } from "../ui";

export function useTileDrag(
  accounts: AccountView[],
  colors: { accent: string; foregroundMuted: string },
  save: (ids: string[]) => void,
) {
  const [nodes] = useState(() => new Map<string, View>());
  const active = useRef<{ x: number; y: number; ids: string[]; frames: Map<string, LayoutRectangle> } | null>(null);
  const [offset] = useState(() => new Animated.ValueXY());
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [focus, setFocus] = useState("");

  function move(from: number, to: number) {
    if (from === to || !accounts[to]) return;
    const ids = accounts.map((a) => a.id);
    ids.splice(to, 0, ...ids.splice(from, 1));
    save(ids);
  }

  function hit({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) {
    const drag = active.current;
    if (!drag) return -1;
    offset.setValue({ x: pageX - drag.x, y: pageY - drag.y });
    return accounts.findIndex(({ id }) => {
      const box = drag.frames.get(id);
      return box && pageX >= box.x && pageX <= box.x + box.width && pageY >= box.y && pageY <= box.y + box.height;
    });
  }

  function cancel() {
    active.current = null;
    setSource("");
    setTarget("");
    offset.setValue({ x: 0, y: 0 });
  }

  return {
    ref: (id: string) => (node: View | null) => {
      if (node) nodes.set(id, node);
      else nodes.delete(id);
    },
    style: (id: string): Animated.WithAnimatedValue<ViewStyle> | undefined => {
      if (source === id)
        return {
          zIndex: 1,
          transform: [...offset.getTranslateTransform(), { scale: 0.94 }],
          borderRadius: RADIUS.card,
          ...focusRing(true, colors.accent),
        };
      return target === id ? { borderRadius: RADIUS.card, ...focusRing(true, colors.accent) } : undefined;
    },
    grip: ({ id, label }: AccountView, index: number) => (
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={`Reorder ${label}`}
        accessibilityValue={{ min: 1, max: accounts.length, now: index + 1 }}
        aria-valuemin={1}
        aria-valuemax={accounts.length}
        aria-valuenow={index + 1}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(e) => move(index, index + (e.nativeEvent.actionName === "increment" ? 1 : -1))}
        onFocus={(event) => focusVisible(event) && setFocus(id)}
        onBlur={() => setFocus("")}
        {...(Platform.OS === "web"
          ? {
              tabIndex: 0,
              onKeyDown: (e: { key: string; preventDefault(): void }) => {
                if (e.key === "Escape") return cancel();
                if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
                e.preventDefault();
                move(index, index + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1));
              },
            }
          : {})}
        onStartShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
        onResponderGrant={({ nativeEvent: { pageX, pageY } }) => {
          const frames = new Map<string, LayoutRectangle>();
          active.current = { x: pageX, y: pageY, ids: accounts.map((a) => a.id), frames };
          nodes.forEach((node, key) => {
            node.measureInWindow((x, y, width, height) => frames.set(key, { x, y, width, height }));
          });
          setSource(id);
        }}
        onResponderMove={(e) => setTarget(accounts[hit(e)]?.id ?? "")}
        onResponderRelease={(e) => {
          const ids = active.current?.ids;
          const to = hit(e);
          cancel();
          if (ids?.length === accounts.length && accounts.every((a, i) => a.id === ids[i])) move(index, to);
        }}
        onResponderTerminate={cancel}
        style={
          {
            width: targetSize(24),
            height: targetSize(32),
            marginLeft: -8,
            marginRight: -6,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: 8,
            ...focusRing(focus === id && !source, colors.accent),
            // Inside the handle, or the avatar beside it covers the ring. Its corners match the rings around buttons.
            outlineOffset: -2,
            ...(Platform.OS === "web"
              ? { cursor: source === id ? "grabbing" : "grab", touchAction: "none", userSelect: "none" }
              : null),
          } as ViewStyle
        }
      >
        <Icon name="GripVertical" size={16} color={colors.foregroundMuted} />
      </View>
    ),
  };
}
