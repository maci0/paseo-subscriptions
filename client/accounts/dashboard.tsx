import { useState } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSelect, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { describeReopen, formatResetIn, formatUsd, isDisabled } from "../../shared/format";
import type { AccountView, Family, StateView } from "../../shared/model";
import { previewRoute, setCliLoginsHidden } from "../../shared/rpc";
import { MONO, quotaPalette } from "../colors";
import { AlertText, Badge, Button, Card, focusRing, Icon, RADIUS, targetSize, useText } from "../ui";
import { describe, type ZeroSubStore } from "../store";
import type { metrics, AccountSort } from "./metrics";
import { keyedTextRows } from "./text-rows";

type Theme = PluginSurfaceProps["theme"];
type Filter = "all" | AccountView["status"];
export const filterLabels: Record<Filter, string> = {
  all: "All accounts",
  ready: "Ready",
  limited: "Limit reached",
  disabled: "Disabled",
  signed_out: "Signed out",
  checking: "Checking",
};

const FILTER_EMPTY: Partial<Record<Filter, string>> = {
  all: "No accounts to show.",
  limited: "None have reached their limit right now.",
  checking: "None are being checked right now.",
};

/** Empty-filter sentence for a status; the filter labels ("Limit reached") are not state phrases. */
export function filterEmptyText(filter: Filter): string {
  return FILTER_EMPTY[filter] ?? `None are ${filterLabels[filter].toLowerCase()} right now.`;
}
const filters = (Object.keys(filterLabels) as Filter[]).map((value) => ({ value, label: filterLabels[value] }));

/** Per-status counts for the Show filter, so a status with no accounts can be skipped before picking it. */
function filterOptions(accounts: readonly AccountView[]) {
  const counts = new Map<Filter, number>();
  for (const account of accounts) {
    const key: Filter = isDisabled(account) ? "disabled" : account.status;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return filters.map(({ value, label }) => ({
    value,
    label: value === "all" ? label : `${label} (${counts.get(value) ?? 0})`,
  }));
}
export type Display = { dense: boolean; sort: AccountSort; filter: Filter };
export const initialDisplay: Display = { dense: false, sort: "priority", filter: "all" };

export function DisplayControls({
  display,
  change,
  store,
  state,
}: {
  display: Display;
  change(value: Display): void;
  store: ZeroSubStore;
  state: StateView | null;
}) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  async function toggle(hidden: boolean) {
    setSaving(true);
    try {
      const result = await store.rpc(setCliLoginsHidden, { hidden });
      toast.show(describeReopen(hidden ? "Eligible CLI logins hidden" : "CLI logins shown", result), {
        variant: result.failed.length ? "warning" : "success",
      });
    } catch (error) {
      toast.error(describe(error));
    } finally {
      setSaving(false);
    }
  }
  return (
    <SettingsCard>
      <SettingsSelect
        label="Layout"
        value={display.dense ? "table" : "cards"}
        options={[
          { label: "Cards", value: "cards" },
          { label: "Table", value: "table" },
        ]}
        onValueChange={(value) => change({ ...display, dense: value === "table" })}
      />
      <SettingsSelect<AccountSort>
        label="Sort by"
        value={display.sort}
        options={[
          { label: "Custom order", value: "custom" },
          { label: "Priority", value: "priority" },
          { label: "Most remaining", value: "room" },
          { label: "Earliest reset", value: "reset" },
          { label: "Highest cost", value: "cost" },
        ]}
        onValueChange={(sort) => change({ ...display, sort })}
      />
      <SettingsSelect<Filter>
        label="Show"
        value={display.filter}
        options={filterOptions(
          state?.hideCliLogins
            ? (state.accounts ?? []).filter((a) => a.kind !== "main" || !isDisabled(a))
            : (state?.accounts ?? []),
        )}
        onValueChange={(filter) => change({ ...display, filter })}
      />
      <SettingsSwitch
        label="Hide and disable CLI logins"
        value={state?.hideCliLogins ?? false}
        disabled={!state || saving}
        hint={`Pi and logins without a replacement stay visible. Existing chats move when possible.${state?.paidApiFallback ? " Paid fallback may incur charges." : ""}`}
        onValueChange={toggle}
      />
    </SettingsCard>
  );
}

export function selectionLabel(state: StateView, account: AccountView) {
  if (account.nextAgentUntil) return "One-time pick";
  if (account.auth === "api") return account.isDefault ? "Paid default" : "Paid fallback";
  if (!state.balanceNewAgents) return account.isDefault ? "Default" : "Fallback";
  return state.routingStrategy === "weighted"
    ? "Weighted rotation"
    : state.routingStrategy === "soonest"
      ? "Soonest reset"
      : "Available quota";
}

export function RoutePreview({
  theme,
  store,
  family,
  accounts,
}: {
  theme: Theme;
  store: ZeroSubStore;
  family: Family;
  accounts: AccountView[];
}) {
  const text = useText(theme);
  const [model, setModel] = useState("");
  const [unavailable, setUnavailable] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<
    { selected: string | null; reasons: { label: string; reason: string }[] } | string | null
  >(null);
  async function run() {
    setBusy(true);
    try {
      setResult(await store.rpc(previewRoute, { family, model, unavailable: unavailable || undefined }));
    } catch (error) {
      setResult(describe(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card theme={theme}>
      <Text style={text.strong}>Routing preview</Text>
      <Text style={text.small}>
        Check which account a new agent would use{family === "claude" ? " in Claude Auto mode" : ""}. No credits spent.
      </Text>
      <SettingsCard>
        <SettingsSelect
          label="Skip account"
          disabled={busy}
          value={unavailable}
          options={[{ label: "None", value: "" }, ...accounts.map((a) => ({ value: a.id, label: a.label }))]}
          onValueChange={(value) => {
            setUnavailable(value);
            setResult(null);
          }}
        />
      </SettingsCard>
      <TextInput
        accessibilityLabel="Optional model"
        placeholder="Model ID (optional)"
        placeholderTextColor={theme.colors.foregroundMuted}
        maxLength={200}
        value={model}
        editable={!busy}
        onChangeText={(value) => {
          setModel(value);
          setResult(null);
        }}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          color: theme.colors.foreground,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: RADIUS.field,
          padding: 8,
        }}
      />
      <View style={{ alignSelf: "flex-start" }}>
        <Button theme={theme} size="small" label="Check routing" busy={busy} onPress={run} />
      </View>
      {!busy && result ? (
        <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
          {typeof result === "string" ? (
            <AlertText theme={theme} selectable tone="danger">
              {result}
            </AlertText>
          ) : (
            <>
              <Text style={text.strong}>
                {result.selected ? `Next agent · ${result.selected}` : "No available account"}
              </Text>
              {keyedTextRows(result.reasons, ({ label, reason }) => JSON.stringify([label, reason])).map(
                ({ key, row: { label, reason } }) => (
                  <View key={key} style={{ flexDirection: "row", gap: 12 }}>
                    <Text style={[text.muted, { flex: 1 }]}>{label}</Text>
                    <Text style={[text.muted, { flexShrink: 1, textAlign: "right" }]}>{reason}</Text>
                  </View>
                ),
              )}
            </>
          )}
        </View>
      ) : null}
    </Card>
  );
}

export function TableHeader({ theme, compact }: { theme: Theme; compact: boolean }) {
  const text = useText(theme);
  return (
    <View style={{ flexDirection: "row", paddingHorizontal: 12, paddingVertical: 6, gap: 6 }}>
      <Text style={[text.small, { flex: 1 }]}>Account</Text>
      <Text style={[text.small, { width: 64 }]}>Status</Text>
      <Text style={[text.small, { width: 50, textAlign: "right" }]}>Left</Text>
      {!compact ? (
        <>
          <Text style={[text.small, { width: 85, textAlign: "right" }]}>Reset</Text>
          <Text style={[text.small, { width: 83, textAlign: "right" }]}>Cost</Text>
          <Text style={[text.small, { width: 105, textAlign: "right" }]}>Priority / weight</Text>
        </>
      ) : null}
      <View style={{ width: 14 }} />
    </View>
  );
}

export function AccountRow({
  theme,
  account,
  compact,
  next,
  open,
  toggle,
  stats,
}: {
  theme: Theme;
  account: AccountView;
  compact: boolean;
  next: boolean;
  open: boolean;
  toggle(): void;
  stats: ReturnType<typeof metrics>;
}) {
  const text = useText(theme);
  const disabled = isDisabled(account);
  const status = disabled
    ? "Disabled"
    : account.status === "ready"
      ? stats.stale
        ? "Stale"
        : next
          ? "Next"
          : "Ready"
      : account.status === "limited"
        ? "Limited"
        : account.status === "checking"
          ? "Checking"
          : "Signed out";
  const reset = stats.reset ? formatResetIn(new Date(stats.reset).toISOString()) : null;
  const room = stats.room === null ? "–" : `${Math.round(stats.room)}%`;
  const cost = stats.cost === null ? "–" : formatUsd(stats.cost);
  const alert = stats.forecast ?? stats.waste;
  const detail = [compact && reset && `Resets ${reset}`, compact && stats.cost !== null && `Cost ${cost}`, alert]
    .filter(Boolean)
    .join(" · ");
  const palette = quotaPalette(theme.colors.surface1);
  const [focused, setFocused] = useState(false);
  const statusColor =
    account.status === "limited" || account.status === "signed_out"
      ? (palette?.critical ?? theme.colors.foreground)
      : stats.stale
        ? (palette?.warn ?? theme.colors.foreground)
        : next
          ? theme.colors.accent
          : theme.colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      aria-expanded={open}
      onPress={toggle}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      accessibilityLabel={[
        account.label,
        status,
        stats.room !== null && `${room} left`,
        reset && `Resets ${reset}`,
        stats.cost !== null && `Cost ${cost}`,
        alert,
      ]
        .filter(Boolean)
        .join(", ")}
      style={{
        minHeight: targetSize(44),
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: open || disabled ? theme.colors.surface2 : theme.colors.surface1,
        justifyContent: "center",
        ...focusRing(focused, theme.colors.accent),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={[text.strong, { flex: 1 }]}>
          {account.label}
        </Text>
        {disabled ? (
          <View style={{ width: 64, alignItems: "flex-start" }}>
            <Badge theme={theme} label={status} tone="inverse" />
          </View>
        ) : (
          <Text style={[text.small, { width: 64, color: statusColor }]}>{status}</Text>
        )}
        <Text style={[text.small, { fontFamily: MONO, width: 50, textAlign: "right" }]}>{room}</Text>
        {!compact ? (
          <>
            <Text style={[text.small, { width: 85, textAlign: "right" }]}>{reset ?? "–"}</Text>
            <Text style={[text.small, { fontFamily: MONO, width: 83, textAlign: "right" }]}>{cost}</Text>
            <Text style={[text.small, { width: 105, textAlign: "right" }]}>
              {account.auth === "api" || account.family === "pi"
                ? "–"
                : `${account.priority ?? "–"} / ${account.weight ?? 1}×`}
            </Text>
          </>
        ) : null}
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
      </View>
      {detail ? <Text style={text.small}>{detail}</Text> : null}
    </Pressable>
  );
}
