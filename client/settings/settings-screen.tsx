import { type PluginSurfaceProps, useHosts, useSettings } from "@getpaseo/plugin/client";
import {
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Platform, Text, View } from "react-native";
import { formatAge } from "../../shared/format";
import type { BackupSummary } from "../../shared/model";
import {
  DEFAULT_CONTINUE_PROMPT,
  effectiveModelFallbacks,
  MAX_FAILOVER_RETRIES,
  type Preferences,
  preferences,
  STRATEGY_LABEL,
} from "../../shared/preferences";
import { listBackups, restoreBackup } from "../../shared/rpc";
import { useSegments } from "../segments";
import { describe, useShown, useStore, type ZeroSubStore } from "../store";
import { ACTIONS, Button, PRETTY, useText } from "../ui";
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
  const segments = useSegments(theme);
  const text = useText(theme);
  const multiHost = useHosts().length > 1;
  // What's typed into the follow-up box, over which saved message. The box only takes its text when
  // made, so it's made again once the saved one changes (restored, say, or on another device).
  const [draft, setDraft] = useState<{ over: string; text: string } | null>(null);
  // Whether the last save was the follow-up's: its box says why that failed, the top any other.
  const [savedPrompt, setSavedPrompt] = useState(false);
  // The box goes while the settings can't be shown (a refresh failed, say), and what's typed with it.
  if (settings.status !== "ready" && draft) setDraft(null);
  if (settings.status === "loading")
    return (
      <Text accessibilityLiveRegion="polite" style={[text.muted, { marginBottom: 24 }]}>
        Loading preferences…
      </Text>
    );
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Preferences">
        <SettingsCard>
          <SettingsAction
            label="Couldn't load preferences"
            error={settings.error}
            actionLabel="Reload"
            onPress={() => void settings.reload()}
          />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Restore defaults"
              error={settings.saveError}
              actionLabel="Restore"
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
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
    <View style={PRETTY}>
      {settings.saveError && !savedPrompt ? (
        <Text accessibilityRole="alert" style={[text.danger, { marginBottom: 12 }]}>
          {settings.saveError}
        </Text>
      ) : null}
      {multiHost ? (
        <Text style={[text.muted, { marginBottom: 12 }]}>
          Settings apply to {host.label} only. Each host has its own accounts.
        </Text>
      ) : null}
      {!onOpenAccounts ? (
        <View style={{ marginBottom: 16 }}>
          {segments({
            role: "tab",
            label: "Settings",
            options: tabs.map((name) => ({ value: name, label: name })),
            value: tab,
            onChange: setTab,
          })}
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
                hint="Reload retries after an automatic switch. 0 tries once."
                options={failoverRetryOptions}
                value={String(settings.values.failoverRetries)}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(value) => save({ failoverRetries: Number(value) })}
              />
              <SettingsSwitch
                label="Use banked resets"
                hint="When all accounts hit their limits, use a reset before paying. This can't be undone."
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
                hint="Notify once per window at this threshold. Account overrides apply."
                options={alertOptions}
                value={String(settings.values.usageAlert)}
                disabled={settings.saving}
                onValueChange={(value) => save({ usageAlert: Number(value) })}
              />
              <SettingsSwitch
                label="Reset and renewal alerts"
                hint="Notify once, a day before a banked reset expires or a plan renews."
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
                hint="Switch within a ChatGPT workspace. Use a new tab across workspaces, for email-only logins or when workspace credits run out. On failure, restore the account and open a new tab."
                value={settings.values.codexSameConversation}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(codexSameConversation) => save({ codexSameConversation })}
              />
              <SettingsSwitch
                label="Keep going after a switch"
                hint="Send a follow-up after a switch or banked reset. Also enables ChatGPT handoffs."
                value={settings.values.autoContinue}
                disabled={settings.saving}
                onValueChange={(autoContinue) => save({ autoContinue })}
              />
              <SettingsSwitch
                label="Resume when quota returns"
                hint="Use the current subscription or switch if enabled."
                value={settings.values.autoResumeAfterLimit}
                disabled={settings.saving || !settings.values.autoContinue}
                onValueChange={(autoResumeAfterLimit) => save({ autoResumeAfterLimit })}
              />
              {/* Narrow enough that Paseo puts the box under its label, where it fits the default message. */}
              <View style={{ maxWidth: 380 }}>
                <SettingsInput
                  key={saved}
                  label="Follow-up message"
                  initialValue={message}
                  onChangeText={(text) => setDraft({ over: saved, text })}
                  disabled={settings.saving || !settings.values.autoContinue}
                  error={savedPrompt ? settings.saveError : null}
                />
              </View>
              {typed && typed !== saved ? (
                <SettingsAction
                  label="Save the follow-up message"
                  actionLabel="Save"
                  disabled={settings.saving}
                  onPress={() => save({ continuePrompt: typed })}
                />
              ) : null}
              {saved !== DEFAULT_CONTINUE_PROMPT ? (
                <SettingsAction
                  label="Restore the default follow-up"
                  actionLabel="Restore"
                  disabled={settings.saving}
                  onPress={() => save({ continuePrompt: DEFAULT_CONTINUE_PROMPT })}
                />
              ) : null}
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
                hint="Copy the conversation to a new agent; the original stays. Claude and ChatGPT keep permissions at least as strict. OpenCode's Plan or Build policy on this host may allow more."
                value={settings.values.forkOtherProvider}
                disabled={settings.saving || !settings.values.autoSwitch}
                onValueChange={(forkOtherProvider) => save({ forkOtherProvider })}
              />
              <ForkDestinationRows values={settings.values} saving={settings.saving} onSave={save} />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Continue on OpenCode">
            <OpenCodeForkRows values={settings.values} saving={settings.saving} onSave={save} />
          </SettingsSection>
        </View>
      ) : null}
      {onOpenAccounts || tab === "Setup" ? (
        <View aria-label="Setup" {...(Platform.OS === "web" ? { role: "tabpanel" as const } : {})}>
          <SettingsSection title="New agents">
            <SettingsCard>
              {onOpenAccounts ? (
                <SettingsAction
                  label="Add, remove and choose default accounts"
                  actionLabel="Open accounts"
                  onPress={onOpenAccounts}
                />
              ) : null}
              <SettingsSelect<Preferences["routingStrategy"] | "default">
                label="Account selection"
                hint={
                  !settings.values.balanceNewAgents
                    ? "Default if available."
                    : settings.values.routingStrategy === "soonest"
                      ? "Soonest weekly reset within each priority, then short windows."
                      : settings.values.routingStrategy === "weighted"
                        ? "Split starts by weight within each priority."
                        : settings.values.routingStrategy === "fill_first"
                          ? "Fill one account before spilling to the next (best prompt caching)."
                          : "Compare quota within each priority."
                }
                options={[
                  { value: "default", label: "Default account" },
                  { value: "usage", label: STRATEGY_LABEL.usage },
                  { value: "soonest", label: STRATEGY_LABEL.soonest },
                  { value: "weighted", label: STRATEGY_LABEL.weighted },
                  { value: "fill_first", label: STRATEGY_LABEL.fill_first },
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
              <SettingsSwitch
                label="Move agents to the new default"
                hint="When off, open agents keep their account across reopens while usable. New and closed agents follow the new default. Codex threads stay put."
                value={settings.values.moveAgentsOnDefaultChange}
                disabled={settings.saving}
                onValueChange={(moveAgentsOnDefaultChange) => save({ moveAgentsOnDefaultChange })}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Backup model">
            <ModelFallback
              key={JSON.stringify(effectiveModelFallbacks(settings.values))}
              rules={effectiveModelFallbacks(settings.values)}
              save={(modelFallbacks) => save({ modelFallbacks, modelFallback: null })}
              saving={settings.saving}
            />
          </SettingsSection>
          <SettingsSection title="Composer">
            <ComposerPillRows values={settings.values} saving={settings.saving} onSave={save} />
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
                  hint="Claude providers whose only own setting is CLAUDE_CONFIG_DIR use your Claude accounts too. Each account gets a home in that folder with its MCP servers, settings and history, and signs in there once from its card. Off by default."
                  value={settings.values.routeClaudeConfigDirs}
                  disabled={settings.saving}
                  onValueChange={(routeClaudeConfigDirs) => save({ routeClaudeConfigDirs })}
                />
              ) : null}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Experimental">
            <SettingsCard>
              <SettingsSwitch
                label="Isolated in-app browser profiles (Experimental)"
                hint="Save an isolated in-app browser profile per account during sign-in so browser logins and cookies stay separate."
                value={settings.values.experimental.isolatedBrowserProfiles}
                disabled={settings.saving}
                onValueChange={(isolatedBrowserProfiles) =>
                  save({ experimental: { ...settings.values.experimental, isolatedBrowserProfiles } })
                }
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Backups">
            <BackupsCard theme={theme} store={store} />
          </SettingsSection>
        </View>
      ) : null}
    </View>
  );
}

function BackupsCard({ theme, store }: { theme: PluginSurfaceProps["theme"]; store: ZeroSubStore }) {
  const toast = useToast();
  const text = useText(theme);
  const shown = useShown();
  const [backups, setBackups] = useState<BackupSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<BackupSummary | null>(null);
  const [restoring, setRestoring] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await store.rpc(listBackups, {});
      if (shown.current) setBackups(result.backups);
    } catch (err) {
      if (shown.current) setError(describe(err));
    } finally {
      if (shown.current) setLoading(false);
    }
  };

  const applyRestore = async (target: BackupSummary) => {
    setRestoring(true);
    try {
      const result = await store.rpc(restoreBackup, { name: target.name });
      if (!shown.current) return;
      setConfirm(null);
      toast.show(`Restored ${result.accounts} accounts`, { variant: "success" });
      await load();
    } catch (err) {
      if (shown.current) toast.error(describe(err));
    } finally {
      if (shown.current) setRestoring(false);
    }
  };

  return (
    <>
      <SettingsCard>
        <SettingsAction
          label="Registry snapshots"
          hint={
            backups
              ? backups.length
                ? `${backups.length} snapshot${backups.length === 1 ? "" : "s"}. Current state is saved before restoring.`
                : "No snapshots yet. Backups are written before registry changes."
              : "Inspect or restore previous account registries."
          }
          error={error}
          actionLabel={backups ? "Refresh" : "Show"}
          disabled={loading || restoring}
          onPress={() => void load()}
        />
        {backups?.map((backup) => {
          const parts = [
            backup.addedLabels.length ? `+${backup.addedLabels.join(", ")}` : "",
            backup.removedLabels.length ? `-${backup.removedLabels.join(", ")}` : "",
          ].filter(Boolean);
          return (
            <SettingsAction
              key={backup.name}
              label={`${backup.at ? formatAge(backup.at) : backup.name} · ${backup.accountCount} account${backup.accountCount === 1 ? "" : "s"}`}
              hint={parts.length ? parts.join(" · ") : "Same accounts as now"}
              actionLabel="Restore"
              disabled={restoring}
              onPress={() => setConfirm(backup)}
            />
          );
        })}
      </SettingsCard>
      {confirm ? (
        <Modal title="Restore registry backup" open onOpenChange={(open) => !open && !restoring && setConfirm(null)}>
          <Modal.Content>
            <View style={{ gap: 12 }}>
              <Text style={text.body}>
                Restore {confirm.accountCount} account{confirm.accountCount === 1 ? "" : "s"} from{" "}
                {confirm.at ? formatAge(confirm.at) : confirm.name}? Your current registry is backed up first.
              </Text>
              <View style={ACTIONS}>
                <Button
                  theme={theme}
                  tone="secondary"
                  label="Cancel"
                  disabled={restoring}
                  onPress={() => setConfirm(null)}
                />
                <Button
                  theme={theme}
                  tone="danger"
                  label="Restore"
                  busy={restoring}
                  onPress={() => void applyRestore(confirm)}
                />
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
