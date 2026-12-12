import { useState } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { formatResetIn } from "../../shared/format";
import type { AccountView, Family, StateView } from "../../shared/model";
import { previewRoute } from "../../shared/rpc";
import { Button, Card, Icon, useText } from "../ui";
import { describe, type ZeroSubStore } from "../store";
import { metrics, type AccountSort } from "./metrics";

type Theme = PluginSurfaceProps["theme"];
type Filter = "all" | AccountView["status"];
export type Display = { dense: boolean; sort: AccountSort; filter: Filter };
export const initialDisplay: Display = { dense: false, sort: "priority", filter: "all" };

export function DisplayControls({ display, change }: { display: Display; change(value: Display): void }) {
  return <SettingsCard>
    <SettingsSelect label="Layout" value={display.dense ? "table" : "cards"}
      options={[{ label: "Cards", value: "cards" }, { label: "Table", value: "table" }]}
      onValueChange={value => change({ ...display, dense: value === "table" })} />
    <SettingsSelect<AccountSort> label="Sort by" value={display.sort} options={[
      { label: "Priority", value: "priority" }, { label: "Most remaining", value: "room" },
      { label: "Earliest reset", value: "reset" }, { label: "Highest cost", value: "cost" },
    ]} onValueChange={sort => change({ ...display, sort })} />
    <SettingsSelect<Filter> label="Show" value={display.filter} options={[
      { label: "All accounts", value: "all" }, { label: "Ready", value: "ready" }, { label: "Limit reached", value: "limited" },
      { label: "Disabled", value: "disabled" }, { label: "Signed out", value: "signed_out" },
    ]} onValueChange={filter => change({ ...display, filter })} />
  </SettingsCard>;
}

export function selectionLabel(state: StateView, account: AccountView) {
  if (account.nextAgentUntil) return "One-time pick";
  if (account.auth === "api") return account.isDefault ? "Paid default" : "Paid fallback";
  if (!state.balanceNewAgents) return account.isDefault ? "Default" : "Fallback";
  return state.routingStrategy === "weighted" ? "Weighted rotation" : state.routingStrategy === "soonest" ? "Soonest reset" : "Available quota";
}

export function RoutePreview({ theme, store, family, accounts }: {
  theme: Theme; store: ZeroSubStore; family: Family; accounts: AccountView[];
}) {
  const text = useText(theme);
  const [model, setModel] = useState("");
  const [unavailable, setUnavailable] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  async function run() {
    setBusy(true);
    try {
      const preview = await store.rpc(previewRoute, { family, model, unavailable: unavailable || undefined });
      setResult([preview.selected ? "Next · " + preview.selected : "No available account",
        ...preview.reasons.map(row => row.label + " — " + row.reason)].join("\n"));
    } catch (error) {
      setResult(describe(error));
    } finally {
      setBusy(false);
    }
  }
  return <Card theme={theme}>
    <Text style={text.strong}>Preview a new agent</Text>
    <Text style={text.small}>Uses current readings{family === "claude" ? " and Claude Auto mode" : ""}. Starts no agent and spends no credits.</Text>
    <SettingsCard>
      <SettingsSelect label="Simulate unavailable" disabled={busy} value={unavailable}
        options={[{ label: "None", value: "" }, ...accounts.map(a => ({ value: a.id, label: a.label }))]}
        onValueChange={value => { setUnavailable(value); setResult(""); }} />
    </SettingsCard>
    <TextInput accessibilityLabel="Optional model" placeholder="Model (optional)" value={model} editable={!busy}
      onChangeText={value => { setModel(value); setResult(""); }} autoCapitalize="none" autoCorrect={false}
      style={{ color: theme.colors.foreground, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 8 }} />
    <Button theme={theme} size="small" label="Run preview" busy={busy} onPress={run} />
    {result ? <Text selectable style={text.muted}>{result}</Text> : null}
  </Card>;
}

export function TableHeader({ theme, compact }: { theme: Theme; compact: boolean }) {
  const text = useText(theme);
  return <View style={{ flexDirection: "row", paddingHorizontal: 8, gap: 6 }}>
    <Text style={[text.small, { flex: 1 }]}>Account</Text>
    <Text style={[text.small, { width: 64 }]}>Status</Text>
    <Text style={[text.small, { width: 50, textAlign: "right" }]}>{compact ? "Left / $" : "Left"}</Text>
    {!compact ? <>
      <Text style={[text.small, { width: 85, textAlign: "right" }]}>Reset</Text>
      <Text style={[text.small, { width: 83, textAlign: "right" }]}>Cost</Text>
      <Text style={[text.small, { width: 85, textAlign: "right" }]}>Priority · ×</Text>
    </> : null}
    <View style={{ width: 14 }} />
  </View>;
}

export function AccountRow({ theme, account, compact, next, open, toggle, stats }: {
  theme: Theme; account: AccountView; compact: boolean; next: boolean; open: boolean; toggle(): void; stats: ReturnType<typeof metrics>;
}) {
  const text = useText(theme);
  const status = account.status === "ready" ? stats.stale ? "Stale" : next ? "Next" : "Ready" :
    account.status === "limited" ? "Limited" : account.status === "disabled" ? "Disabled" : account.status === "checking" ? "Checking" : "Signed out";
  const reset = stats.reset ? formatResetIn(new Date(stats.reset).toISOString()) : null;
  const room = stats.room === null ? "—" : Math.round(stats.room) + "%";
  const cost = stats.cost === null ? "—" : "$" + stats.cost.toFixed(2);
  const alert = stats.forecast ?? stats.waste;
  return <Pressable accessibilityRole="button" aria-expanded={open} onPress={toggle}
    accessibilityLabel={[account.label, status, room + " left", reset && "Resets " + reset, cost, alert].filter(Boolean).join(", ")}
    style={{ minHeight: 42, paddingHorizontal: 8, paddingVertical: 5, borderBottomWidth: 1, borderColor: theme.colors.border,
      backgroundColor: open ? theme.colors.surface2 : theme.colors.surface1, justifyContent: "center" }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text numberOfLines={1} style={[text.strong, { flex: 1 }]}>{account.label}</Text>
      <Text style={[text.small, { width: 64, color: next ? theme.colors.accent : theme.colors.foregroundMuted }]}>{status}</Text>
      <Text style={[text.small, { width: 50, textAlign: "right" }]}>{account.auth === "api" && compact ? cost : room}</Text>
      {!compact ? <>
        <Text style={[text.small, { width: 85, textAlign: "right" }]}>{reset ?? "—"}</Text>
        <Text style={[text.small, { width: 83, textAlign: "right" }]}>{cost}</Text>
        <Text style={[text.small, { width: 85, textAlign: "right" }]}>{account.auth === "api" ? "—" : (account.priority ?? "–") + " · " + (account.weight ?? 1) + "×"}</Text>
      </> : null}
      <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
    </View>
    {(compact && reset) || alert ? <Text style={text.small}>{[compact && reset && "Resets " + reset, alert].filter(Boolean).join(" · ")}</Text> : null}
  </Pressable>;
}
