import { SettingsSwitch } from "@getpaseo/plugin/client/ui";
import type { Preferences } from "../../shared/preferences";

/**
 * The account pill's two switches, on Settings → Plugins → zerosub and on the Accounts
 * screen, where the other switches people look for are.
 */
export function ComposerPillRows({
  values,
  saving,
  onSave,
}: {
  values: Preferences;
  saving: boolean;
  onSave(patch: Partial<Preferences>): void;
}) {
  return (
    <>
      <SettingsSwitch
        label="Show the account pill in the composer"
        hint="Appears on Claude and Codex agents once a provider has two or more accounts."
        value={values.showComposerPill}
        disabled={saving}
        onValueChange={(showComposerPill) => onSave({ showComposerPill })}
      />
      <SettingsSwitch
        label="Show the account pill where the Account control doesn't fit"
        hint="On Paseo 0.16 and later, this shows the account and usage in the message box when the Account control fits, or above it when the control moves under the model. Phones always show the pill. Off, the control shows only the account name and the pill is reserved for banked resets, cross-provider continuations and Continue on OpenCode."
        value={values.keepComposerPill}
        disabled={saving || !values.showComposerPill}
        onValueChange={(keepComposerPill) => onSave({ keepComposerPill })}
      />
    </>
  );
}
