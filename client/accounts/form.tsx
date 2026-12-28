import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { type ComponentProps, type ReactNode, useMemo, useState } from "react";
import { Dimensions, Platform, Text, View } from "react-native";
import { listOf } from "../../shared/text";
import { describe, stoppedWaiting, useShown, type ZeroSubStore } from "../store";
import { ACTIONS, Button, ErrorText, PRETTY, RADIUS, useText } from "../ui";

type Theme = PluginSurfaceProps["theme"];

/** A field with its hint or error close by, under `title` unless its dialog says what it is. */
export function Field({ theme, title, children }: { theme: Theme; title?: string; children: ReactNode }) {
  const text = useText(theme);
  return (
    <View style={{ gap: 8, ...PRETTY }}>
      {title ? <Text style={text.strong}>{title}</Text> : null}
      {children}
    </View>
  );
}

/** When a paid account is used, for the form that adds or edits it. `family` is set if it can stand in by itself. */
export const billingNote = (unit: string, family: "Claude" | "ChatGPT" | false, except = "") =>
  `Billed per ${unit}${
    family
      ? `. With paid API accounts turned on, Paseo Subscriptions moves ${family} agents onto it by itself only when every ${family} subscription account is out${
          family === "Claude" ? ", and back once one has room" : "; new agents go back to one once it has room"
        }. You can always pick it for an agent or make it the default. `
      : `, so Paseo Subscriptions never moves agents onto it by itself${except}: it's used only as the default or when you pick it for an agent. `
  }`;

/** A form's buttons on the right: Cancel, `extra`, then the one that submits. All but a busy one lock while saving. */
export function formActions(
  theme: Theme,
  {
    onCancel,
    saving,
    extra,
    ...submit
  }: Omit<ComponentProps<typeof Button>, "theme"> & {
    onCancel(): void;
    saving?: boolean;
    extra?: ReactNode;
  },
) {
  return (
    <View style={ACTIONS}>
      <Button theme={theme} label="Cancel" disabled={saving} onPress={onCancel} />
      {extra}
      <Button theme={theme} tone="primary" tooltipAlign="end" busy={saving} {...submit} />
    </View>
  );
}

/** What a form sends for a field: what was typed, or what's saved by now if it's left as the form opened. */
export const kept = <T,>(typed: T, opened: T, saved: T): T => (typed === opened ? saved : typed);

interface TextInputProps {
  value: string;
  onChangeText(value: string): void;
  placeholder: string;
  label: string;
  /** Match the RPC length limit to prevent rejected input. */
  maxLength: number;
  secure?: boolean;
  /** Ignored where a browser shows the form in Paseo's sheet (under 600px): focus scrolls the sheet out of place. */
  autoFocus?: boolean;
  /** Announced with the field (WCAG 3.3.2, 4.1.3); e.g. a format or an error to fix. */
  hint?: string;
  invalid?: boolean;
  /** Numeric keypad on touch devices; the value is still validated as typed. */
  numeric?: boolean;
  /** Locks this field alone; the hook's `editable` locks the form's. */
  locked?: boolean;
  onSubmit?(): void;
}

/** Draws a form's text inputs. Pass `editable` false while saving: edits made then would be lost. */
export function useTextInput(theme: Theme, editable = true) {
  return useMemo(() => {
    const { colors } = theme;
    const style = {
      color: colors.foreground,
      backgroundColor: colors.surface2,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: RADIUS.control,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
    };
    return (props: TextInputProps) => (
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        placeholderTextColor={colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={props.numeric ? "numbers-and-punctuation" : undefined}
        autoFocus={props.autoFocus && (Platform.OS !== "web" || Dimensions.get("window").width >= 600)}
        secureTextEntry={props.secure}
        editable={editable && !props.locked}
        onSubmitEditing={props.onSubmit}
        style={style}
        accessibilityLabel={props.label}
        accessibilityHint={props.hint}
        aria-invalid={props.invalid ? true : undefined}
      />
    );
  }, [theme, editable]);
}

/**
 * Runs a form's save, one at a time, then refreshes the store; keeps a failure to show, in a toast
 * (unless `toasts` is off) once the form is gone. `done` is skipped then, but a result's `warning` is
 * toasted. `onSaving` hears when a save starts and ends, for what the dialog around the form offers meanwhile.
 */
export function useSave(store: ZeroSubStore, onSaving?: (saving: boolean) => void, toasts = true) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const shown = useShown();
  async function save<Result>(work: () => Promise<Result>, done?: (result: Result) => void): Promise<void> {
    if (saving) return;
    setSaving(true);
    onSaving?.(true);
    setError(null);
    try {
      const result = await work();
      await store.refresh();
      const warning = (result as { warning?: string | null } | undefined)?.warning;
      if (shown.current) done?.(result);
      else if (warning) toast.show(warning, { variant: "warning", durationMs: 8_000 });
    } catch (failure) {
      // Reopened, the form starts from what was saved, so an edit can be taken back.
      const message = stoppedWaiting(failure)
        ? "The host is still working on it. Check the account before trying again."
        : describe(failure);
      if (shown.current) setError(message);
      else if (toasts) toast.error(message);
    } finally {
      setSaving(false);
      onSaving?.(false);
    }
  }
  return { saving, error, setError, save };
}

/** "Enter the name, key and base URL to add this account.", or that nothing changed yet. */
function waitingFor(editing: boolean, missing: string[]): string {
  if (!missing.length) return "No changes yet.";
  return `Enter the ${listOf(missing)} to ${editing ? "save" : "add this account"}.`;
}

/** An account form's error, what its button waits for, and Cancel beside Add or Save. */
export function FormFooter({
  theme,
  editing,
  missing,
  changed = true,
  recheck,
  invalid,
  error,
  saving,
  tooltip,
  onCancel,
  onSubmit,
}: {
  theme: Theme;
  editing: boolean;
  /** Required fields still empty, as the form names them. */
  missing: readonly (string | false)[];
  /** Whether an edit has anything to save. */
  changed?: boolean;
  /** Without an edit, the button checks the saved sign-in again. */
  recheck?: boolean;
  /** What's wrong with a value typed in, which also keeps the button off. */
  invalid?: string | null;
  error: string | null;
  saving: boolean;
  tooltip?: string;
  onCancel(): void;
  onSubmit(): void;
}) {
  const text = useText(theme);
  const absent = missing.filter((name) => name !== false);
  const ready = !invalid && !absent.length && (changed || recheck || !editing);
  const problem = invalid || error;
  return (
    <>
      <ErrorText theme={theme} error={problem} />
      {ready || problem ? null : <Text style={text.small}>{waitingFor(editing, absent)}</Text>}
      {formActions(theme, {
        onCancel,
        saving,
        label: !editing ? "Add account" : changed || !recheck ? "Save" : "Check again",
        tooltip,
        disabled: !ready,
        onPress: onSubmit,
      })}
    </>
  );
}
