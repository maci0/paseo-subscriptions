import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import type { Preferences } from "../../shared/preferences";

/**
 * The card with the account pill's two switches, on Settings → Plugins → Paseo Subscriptions and on the Accounts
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
    <SettingsCard>
      <SettingsSwitch
        label="Show account pill"
        hint="Appears on agents of a provider with two or more accounts, or when a single account has another way to carry on."
        value={values.showComposerPill}
        disabled={saving}
        onValueChange={(showComposerPill) => onSave({ showComposerPill })}
      />
      <SettingsSwitch
        label="Keep usage visible"
        hint="Shows account and usage in the composer or, if the control moves under the model, above it. Phones always show the pill. Off shows only the name except for banked resets, provider handoffs and Continue on OpenCode."
        value={values.keepComposerPill}
        disabled={saving || !values.showComposerPill}
        onValueChange={(keepComposerPill) => onSave({ keepComposerPill })}
      />
    </SettingsCard>
  );
}
