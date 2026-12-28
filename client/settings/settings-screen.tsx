import { type PluginSurfaceProps, useHosts, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  DEFAULT_CONTINUE_PROMPT,
  MAX_FAILOVER_RETRIES,
  type Preferences,
  preferences,
  STRATEGY_LABEL,
} from "../../shared/preferences";
import { focusRing, RADIUS, targetSize } from "../ui";
import { useStore, type ZeroSubStore } from "../store";
import { ComposerPillRows } from "./composer-settings";
import { ForkDestinationRows, ModelFallback, OpenCodeForkRows } from "./fork-settings";

export const alertOptions = [0, 50, 70, 80, 85, 90, 95].map((percent) => ({
  value: String(percent),
  label: percent ? `${percent}%` : "Off",
}));

const failoverRetryOptions = Array.from({ length: MAX_FAILOVER_RETRIES + 1 }, (_, count) => ({
  value: String(count),
  label: String(count),
}));

const tabs = ["Limits", "Resume", "Handoffs", "Setup"] as const;

/** Shared by the Accounts sidebar and plugin preferences. */
export function PreferencesScreen({
  theme,
  host,
  store,
  onOpenAccounts,
}: Pick<PluginSurfaceProps, "theme" | "host"> & { store: ZeroSubStore; onOpenAccounts?(): void }) {
  const settings = useSettings(preferences);
  const claudeConfigDirs = useStore(store).state?.claudeConfigDirs === true;
  const [tab, setTab] = useState<(typeof tabs)[number]>("Limits");
  const [focusedTab, setFocusedTab] = useState<string | null>(null);
  const tabRefs = useRef<(View | null)[]>([]);
  const multiHost = useHosts().length > 1;
  // What's typed into the follow-up box, over which saved message. The box only takes its text when
  // made, so it's made again once the saved one changes (restored, say, or on another device).
  const [draft, setDraft] = useState<{ over: string; text: string } | null>(null);
  // Whether the last save was the follow-up's: its box says why that failed, the top any other.
  const [savedPrompt, setSavedPrompt] = useState(false);
  // The box goes while the settings can't be shown (a refresh failed, say), and what's typed with it.
  if (settings.status !== "ready" && draft) setDraft(null);
  const muted = { color: theme.colors.foregroundMuted };
  if (settings.status === "loading")
    return (
      <Text accessibilityLiveRegion="polite" style={muted}>
        Loading preferences…
      </Text>
    );
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Preferences">
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {settings.error}
        </Text>
        <SettingsAction label="Reload preferences" actionLabel="Reload" onPress={() => void settings.reload()} />
        {settings.status === "invalid" ? (
          <>
            <SettingsAction label="Restore defaults" actionLabel="Restore" onPress={() => void settings.reset()} />
            {settings.saveError ? (
              <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, marginBottom: 12 }}>
                {settings.saveError}
              </Text>
            ) : null}
          </>
        ) : null}
      </SettingsSection>
    );
  }
  const save = (patch: Partial<Preferences>) => {
    setSavedPrompt("continuePrompt" in patch);
    void settings.save({ ...settings.values, ...patch }, settings.revision);
  };
  const saved = settings.values.continuePrompt;
  // Typed into a box made for an earlier saved message: it went with that box, even if the saved
  // message comes back to what it was (restored after a save, say).
  if (draft && draft.over !== saved) setDraft(null);
  const message = draft?.over === saved ? draft.text : saved;
  const typed = draft ? message.trim() : "";
  return (
    <>
      {settings.saveError && !savedPrompt ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {settings.saveError}
        </Text>
      ) : null}
      {multiHost ? (
        <Text style={[muted, { marginBottom: 12 }]}>
          Settings apply to {host.label} only. Each host has its own accounts.
        </Text>
      ) : null}
      {!onOpenAccounts ? (
        <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, marginBottom: 16 }}>
          {tabs.map((name, index) => (
            <Pressable
              key={name}
              accessibilityRole="tab"
              accessibilityLabel={name}
              accessibilityState={{ selected: tab === name }}
              aria-selected={tab === name}
              {...(Platform.OS === "web"
                ? {
                    ref: (node: View | null) => {
                      tabRefs.current[index] = node;
                    },
                    tabIndex: tab === name ? 0 : -1,
                    onKeyDown: (event: { key: string; preventDefault(): void }) => {
                      let next: number;
                      switch (event.key) {
                        case "ArrowRight":
                          next = (index + 1) % tabs.length;
                          break;
                        case "ArrowLeft":
                          next = (index + tabs.length - 1) % tabs.length;
                          break;
                        case "Home":
                          next = 0;
                          break;
                        case "End":
                          next = tabs.length - 1;
                          break;
                        default:
                          return;
                      }
                      const nextTab = tabs[next];
                      if (!nextTab) return;
                      event.preventDefault();
                      setTab(nextTab);
                      tabRefs.current[next]?.focus();
                    },
                  }
                : {})}
              onPress={() => setTab(name)}
              onFocus={() => setFocusedTab(name)}
              onBlur={() => setFocusedTab(null)}
              style={{
                flexGrow: 1,
                paddingHorizontal: 6,
                minHeight: targetSize(36),
                justifyContent: "center",
                alignItems: "center",
                borderRadius: RADIUS.control,
                backgroundColor: tab === name ? theme.colors.foreground : theme.colors.surface2,
                ...focusRing(focusedTab === name, theme.colors.accent),
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  lineHeight: 18,
                  fontWeight: "600",
                  color: tab === name ? theme.colors.surface0 : theme.colors.foreground,
                }}
              >
                {name}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {onOpenAccounts || tab === "Limits" ? (
        <View aria-label="Limits" {...(Platform.OS === "web" ? { role: "tabpanel" as const } : {})}>
          <SettingsSection title="Automatic switching">
            <SettingsCard>
              <SettingsSwitch
                label="Switch at the limit"
                hint="Choose another eligible subscription. Paid fallback is separate."
                value={settings.values.autoSwitch}
                disabled={settings.saving}
                onValueChange={(autoSwitch) => save({ autoSwitch })}
              />
              <SettingsSelect
                label="Reload retries"
                hint="Retry a failed reload after an automatic switch. Choose 0 to stop after the first attempt."
                options={failoverRetryOptions}
                value={String(settings.values.failoverRetries)}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(value) => save({ failoverRetries: Number(value) })}
              />
              <SettingsSwitch
                label="Use banked resets"
                hint="When all accounts hit their limits, use a reset before paying. This can't be undone. Off by default."
                value={settings.values.autoRedeem}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(autoRedeem) => save({ autoRedeem })}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Alerts">
            <SettingsCard>
              <SettingsSelect
                label="Usage alert"
                hint="Notify once per window when usage reaches this level. Accounts can override it."
                options={alertOptions}
                value={String(settings.values.usageAlert)}
                disabled={settings.saving}
                onValueChange={(value) => save({ usageAlert: Number(value) })}
              />
              <SettingsSwitch
                label="Reset and renewal alerts"
                hint="Notify once when a banked reset expires within a day or a renewal is tomorrow."
                value={settings.values.reminderAlerts}
                disabled={settings.saving}
                onValueChange={(reminderAlerts) => save({ reminderAlerts })}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Paid fallback">
            <SettingsCard>
              <SettingsSwitch
                label="Use paid APIs as a last resort"
                hint="Charges can exceed credits. When all subscriptions are limited, disabled or signed out, Claude uses Anthropic or Bedrock and ChatGPT uses OpenAI or Azure. Claude switches back when possible. Off by default. Excludes Pi and API accounts on custom endpoints."
                value={settings.values.paidApiFallback}
                disabled={settings.saving}
                onValueChange={(paidApiFallback) => save({ paidApiFallback })}
              />
              <SettingsSwitch
                label="Use ChatGPT credits at the limit"
                hint="Keep using the account while credits last. New agents may spend them before other subscriptions fill up."
                value={settings.values.useCredits}
                disabled={settings.saving}
                onValueChange={(useCredits) => save({ useCredits })}
              />
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}
      {onOpenAccounts || tab === "Resume" ? (
        <View aria-label="Resume" {...(Platform.OS === "web" ? { role: "tabpanel" as const } : {})}>
          <SettingsSection title="Resume work">
            <SettingsCard>
              <SettingsSwitch
                label="Resume Codex in the same tab"
                hint="Switch in place within a ChatGPT workspace. Other workspaces, email-only logins and depleted workspace credits require a new tab. If resume fails, restore the original account and open a new tab."
                value={settings.values.codexSameConversation}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(codexSameConversation) => save({ codexSameConversation })}
              />
              <SettingsSwitch
                label="Keep going after a switch"
                hint="Send the follow-up after a switch or banked reset. When off, a stopped ChatGPT task stays paused instead of continuing in another tab."
                value={settings.values.autoContinue}
                disabled={settings.saving}
                onValueChange={(autoContinue) => save({ autoContinue })}
              />
              <SettingsInput
                key={saved}
                label="Follow-up message"
                initialValue={message}
                onChangeText={(text) => setDraft({ over: saved, text })}
                disabled={settings.saving || !settings.values.autoContinue}
                error={savedPrompt ? settings.saveError : null}
              />
              <SettingsAction
                label="Save the follow-up message"
                actionLabel="Save"
                disabled={settings.saving || !typed || typed === saved}
                onPress={() => {
                  if (typed && typed !== saved) save({ continuePrompt: typed });
                }}
              />
              <SettingsAction
                label="Restore the default follow-up"
                actionLabel="Restore"
                disabled={settings.saving || settings.values.continuePrompt === DEFAULT_CONTINUE_PROMPT}
                onPress={() => save({ continuePrompt: DEFAULT_CONTINUE_PROMPT })}
              />
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}
      {onOpenAccounts || tab === "Handoffs" ? (
        <View aria-label="Handoffs" {...(Platform.OS === "web" ? { role: "tabpanel" as const } : {})}>
          <SettingsSection title="Continue with another provider">
            <SettingsCard>
              <SettingsSwitch
                label="Fork when all accounts are out"
                hint="Copy the conversation to a new agent. The original stays intact. Claude and ChatGPT keep permissions at least as strict. OpenCode uses this host's Plan or Build policy, which may allow more."
                value={settings.values.forkOtherProvider}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(forkOtherProvider) => save({ forkOtherProvider })}
              />
              <ForkDestinationRows values={settings.values} saving={settings.saving} onSave={save} />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Continue on OpenCode">
            <SettingsCard>
              <OpenCodeForkRows values={settings.values} saving={settings.saving} onSave={save} />
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}
      {onOpenAccounts || tab === "Setup" ? (
        <View aria-label="Setup" {...(Platform.OS === "web" ? { role: "tabpanel" as const } : {})}>
          <SettingsSection title="New agents">
            <SettingsCard>
              {onOpenAccounts ? (
                <SettingsAction
                  label="Add, remove, and choose default accounts"
                  actionLabel="Open accounts"
                  onPress={onOpenAccounts}
                />
              ) : null}
              <SettingsSelect<Preferences["routingStrategy"] | "default">
                label="Account selection"
                hint={
                  !settings.values.balanceNewAgents
                    ? "Use the default when available."
                    : settings.values.routingStrategy === "soonest"
                      ? "Within priority, prefer weekly resets, then short windows."
                      : settings.values.routingStrategy === "weighted"
                        ? "Split starts by weight within each priority."
                        : "Compare quota within each priority."
                }
                options={[
                  { value: "default", label: "Default account" },
                  { value: "usage", label: STRATEGY_LABEL.usage },
                  { value: "soonest", label: STRATEGY_LABEL.soonest },
                  { value: "weighted", label: STRATEGY_LABEL.weighted },
                ]}
                value={settings.values.balanceNewAgents ? settings.values.routingStrategy : "default"}
                disabled={settings.saving}
                onValueChange={(value) =>
                  save({
                    balanceNewAgents: value !== "default",
                    routingStrategy: value === "default" ? "usage" : value,
                  })
                }
              />
              <ModelFallback
                key={JSON.stringify(settings.values.modelFallback)}
                rule={settings.values.modelFallback}
                save={(modelFallback) => save({ modelFallback })}
                saving={settings.saving}
              />
              <SettingsSwitch
                label="Move agents to the new default"
                hint="When off, open agents keep their account across reopens while usable. New and closed agents follow the new default. Codex threads stay put."
                value={settings.values.moveAgentsOnDefaultChange}
                disabled={settings.saving}
                onValueChange={(moveAgentsOnDefaultChange) => save({ moveAgentsOnDefaultChange })}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Composer">
            <SettingsCard>
              <ComposerPillRows values={settings.values} saving={settings.saving} onSave={save} />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Claude sign-ins">
            <SettingsCard>
              <SettingsSwitch
                label="Share MCP sign-ins"
                hint="Copy each MCP server's newest sign-in between Claude accounts every 30 seconds. Claude logins stay separate. Off by default and unavailable on macOS. Turning this off keeps existing copies."
                value={settings.values.shareMcpSignIns}
                disabled={settings.saving}
                onValueChange={(shareMcpSignIns) => save({ shareMcpSignIns })}
              />
              {claudeConfigDirs ? (
                <SettingsSwitch
                  label="Route Claude providers with their own config folder"
                  hint="Off unless you turn it on. A Claude provider whose only own setting is a CLAUDE_CONFIG_DIR uses your Claude accounts too: each account gets a home in that folder with its MCP servers, settings and history, and signs in there once from its card."
                  value={settings.values.routeClaudeConfigDirs}
                  disabled={settings.saving}
                  onValueChange={(routeClaudeConfigDirs) => save({ routeClaudeConfigDirs })}
                />
              ) : null}
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}
    </>
  );
}
