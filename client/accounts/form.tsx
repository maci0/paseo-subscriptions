import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { describe, type ZeroSubStore } from "../store";
import { ACTIONS, Button, CANCEL_TIP, ErrorText, KEEP_TIP, RADIUS, useText } from "../ui";

type Theme = PluginSurfaceProps["theme"];

export function Field({ theme, title, children }: { theme: Theme; title: string; children: ReactNode }) {
  const text = useText(theme);
  return (
    <View style={{ gap: 6 }}>
      <Text style={text.strong}>{title}</Text>
      {children}
    </View>
  );
}

interface TextInputProps {
  value: string;
  onChangeText(value: string): void;
  placeholder: string;
  label: string;
  /** Match the RPC length limit to prevent rejected input. */
  maxLength: number;
  secure?: boolean;
  autoFocus?: boolean;
  /** Share of a wrapping row. */
  flex?: number;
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
        autoFocus={props.autoFocus}
        secureTextEntry={props.secure}
        editable={editable && !props.locked}
        onSubmitEditing={props.onSubmit}
        style={props.flex ? [style, { flex: props.flex, minWidth: 76 * props.flex }] : style}
        accessibilityLabel={props.label}
        accessibilityHint={props.hint}
        aria-invalid={props.invalid ? true : undefined}
      />
    );
  }, [theme, editable]);
}

/**
 * Runs a form's save, one at a time, then refreshes the store; keeps a failure to show. `done` is
 * skipped once the form is gone, so a reply after Back or a tab change doesn't act on what replaced it.
 */
export function useSave(store: ZeroSubStore) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  async function save<Result>(work: () => Promise<Result>, done?: (result: Result) => void): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await work();
      await store.refresh();
      if (shown.current) done?.(result);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setSaving(false);
    }
  }
  return { saving, error, setError, save };
}

/** "Add the name, key and base URL to add this account.", or that nothing changed yet. */
function waitingFor(editing: boolean, missing: string[]): string {
  const last = missing.pop();
  if (!last) return "Change something.";
  return `Add the ${missing.length ? `${missing.join(", ")} and ` : ""}${last} to ${editing ? "save" : "add this account"}.`;
}

/** An account form's error, what its button waits for, and Cancel beside Add or Save. */
export function FormFooter({
  theme,
  editing,
  missing,
  changed = true,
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
  /** What's wrong with a value typed in, which also keeps the button off. */
  invalid?: string | null;
  error: string | null;
  saving: boolean;
  tooltip: string;
  onCancel(): void;
  onSubmit(): void;
}) {
  const text = useText(theme);
  const absent = missing.filter((name) => name !== false);
  const ready = !invalid && !absent.length && (changed || !editing);
  const problem = invalid || error;
  return (
    <>
      <ErrorText theme={theme} error={problem} />
      {ready || problem ? null : <Text style={text.small}>{waitingFor(editing, absent)}</Text>}
      <View style={ACTIONS}>
        <Button
          theme={theme}
          label="Cancel"
          tooltip={editing ? KEEP_TIP : CANCEL_TIP}
          tooltipAlign="end"
          onPress={onCancel}
        />
        <Button
          theme={theme}
          tone="primary"
          label={editing ? "Save" : "Add account"}
          tooltip={tooltip}
          tooltipAlign="end"
          busy={saving}
          disabled={!ready}
          onPress={onSubmit}
        />
      </View>
    </>
  );
}
