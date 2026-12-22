import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";

/** Whether a new Claude account starts on the default sessions folder (`~/.claude/sessions`) or its own. */
export function SessionsSwitch({
  value,
  disabled,
  onValueChange,
}: {
  value: boolean;
  disabled?: boolean;
  onValueChange(value: boolean): void;
}) {
  return (
    <SettingsCard>
      <SettingsSwitch
        label="Use the default sessions folder"
        hint="Claude Code's default, ~/.claude/sessions, where running sessions register, so this account's sessions and those of every account using that folder see each other. Off, it keeps a folder of its own. You can change it later from the account's card."
        value={value}
        disabled={disabled}
        onValueChange={onValueChange}
      />
    </SettingsCard>
  );
}
