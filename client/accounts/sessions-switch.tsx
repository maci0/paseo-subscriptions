import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { sideBySide } from "../../shared/mode";
import { PRETTY } from "../ui";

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
  if (sideBySide) return null;
  return (
    <View style={PRETTY}>
      <SettingsCard>
        <SettingsSwitch
          label="Use the default sessions folder"
          hint="In ~/.claude/sessions, Claude Code's default, this account's running sessions and those of the other accounts there see each other. Off, it keeps a folder of its own. You can change this later."
          value={value}
          disabled={disabled}
          onValueChange={onValueChange}
        />
      </SettingsCard>
    </View>
  );
}
