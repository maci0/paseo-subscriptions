import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { CodexFastUntilSchema, codexFastLive } from "../../shared/codex-fast-date";
import type { AccountView } from "../../shared/model";
import { localDay } from "../../shared/planning";
import { setCodexFastUntil } from "../../shared/rpc";
import type { ZeroSubStore } from "../store";
import { AlertText, Button, ErrorText, useText } from "../ui";
import { formActions, useSave, useTextInput } from "./form";

type Theme = PluginSurfaceProps["theme"];

/** Sets or clears a ChatGPT subscription account's Fast mode end date. */
export function CodexFastModal({
  theme,
  account,
  store,
  onClose,
}: {
  theme: Theme;
  account: AccountView;
  store: ZeroSubStore;
  onClose(): void;
}) {
  const text = useText(theme);
  const toast = useToast();
  const { saving, error, save } = useSave(store);
  const example = localDay(Date.now());
  const input = useTextInput(theme, !saving);
  const current = account.codexFastUntil ?? "";
  const [date, setDate] = useState(current);
  const typed = date.trim();
  const valid = CodexFastUntilSchema.safeParse(typed).success;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const moved = account.codexFastZone !== undefined && account.codexFastZone !== zone;
  const live = codexFastLive(typed, zone, Date.now());
  const changed = live && (typed !== current || moved);
  /** Which button is saving. */
  const [clearing, setClearing] = useState(false);
  const submit = (until: string) => {
    setClearing(!until);
    void save(
      () =>
        store.rpc(setCodexFastUntil, {
          accountId: account.id,
          until,
          zone,
        }),
      () => {
        toast.show(`Fast mode date ${until ? "saved" : "cleared"} for ${account.label}`, { variant: "success" });
        onClose();
      },
    );
  };
  return (
    <Modal title={`Fast mode for ${account.label}`} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <Text style={text.muted}>
          Eligible agents on this account use Fast through the end of that day in your time zone when usage allows. Fast
          typically uses more quota.
        </Text>
        {current && !codexFastLive(current, account.codexFastZone, Date.now()) ? (
          <Text style={text.muted}>The saved date has passed.</Text>
        ) : null}
        {input({
          value: date,
          onChangeText: setDate,
          placeholder: "YYYY-MM-DD",
          label: "Fast mode until, YYYY-MM-DD",
          hint: typed !== "" && !valid ? "Enter a real date" : `For example ${example}`,
          invalid: typed !== "" && !valid,
          maxLength: 10,
          numeric: true,
          autoFocus: true,
          onSubmit: () => (changed ? submit(typed) : undefined),
        })}
        {typed !== "" && !valid ? (
          <AlertText theme={theme}>Use a real date, for example {example}.</AlertText>
        ) : typed !== "" && typed !== current && !live ? (
          <AlertText theme={theme}>That date has passed. Use today or later.</AlertText>
        ) : live && !changed && !saving && !error ? (
          <Text style={text.small}>No changes yet.</Text>
        ) : null}
        <ErrorText theme={theme} error={error} />
        {formActions(theme, {
          onCancel: onClose,
          saving,
          extra: current ? (
            <Button
              theme={theme}
              label="Clear"
              tooltip="Turn Fast mode off for this account"
              tooltipAlign="end"
              busy={saving && clearing}
              disabled={saving}
              onPress={() => submit("")}
            />
          ) : null,
          label: "Save",
          tooltip: "Run this account's agents in Fast mode through this date",
          busy: saving && !clearing,
          disabled: !changed || saving,
          onPress: () => submit(typed),
        })}
      </Modal.Content>
    </Modal>
  );
}
