import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { describeReopen, formatResetIn, formatUsd, isDisabled, usesApiKey } from "../../shared/format";
import type { AccountView, Family, StateView } from "../../shared/model";
import { STRATEGY_LABEL } from "../../shared/preferences";
import { previewRoute, setCliLoginsHidden } from "../../shared/rpc";
import { NUMERALS, quotaPalette } from "../colors";
import { describe, stoppedWaiting, type ZeroSubStore } from "../store";
import { AlertText, Badge, Button, Card, focusRing, focusVisible, Icon, RADIUS, ROW, targetSize, useText } from "../ui";
import { Field, useTextInput } from "./form";
import type { AccountSort, metrics } from "./metrics";
import { keyedTextRows } from "./text-rows";

type Theme = PluginSurfaceProps["theme"];
type Filter = "all" | Exclude<AccountView["status"], "checking">;
export const filterLabels: Record<Filter, string> = {
  all: "All accounts",
  ready: "Ready",
  limited: "Limit reached",
  disabled: "Disabled",
  signed_out: "Signed out",
};

const FILTER_EMPTY: Partial<Record<Filter, string>> = {
  all: "No accounts to show.",
  limited: "None have reached their limit right now.",
};

/** Empty-filter sentence for a status; the filter labels ("Limit reached") are not state phrases. */
export function filterEmptyText(filter: Filter): string {
  return FILTER_EMPTY[filter] ?? `None are ${filterLabels[filter].toLowerCase()} right now.`;
}
const filters = (Object.keys(filterLabels) as Filter[]).map((value) => ({ value, label: filterLabels[value] }));

/** Per-status counts for the Show filter, so a status with no accounts can be skipped before picking it. */
function filterOptions(accounts: readonly AccountView[]) {
  const counts = new Map<string, number>();
  for (const account of accounts) {
    const key = isDisabled(account) ? "disabled" : account.status;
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
  accounts,
}: {
  display: Display;
  change(value: Display): void;
  store: ZeroSubStore;
  state: StateView | null;
  /** The accounts the screen lists, before the filter. */
  accounts: readonly AccountView[];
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
      if (stoppedWaiting(error))
        toast.show("Moving agents off the CLI logins. Timelines say when each switched.", { variant: "info" });
      else toast.error(describe(error));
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
        options={filterOptions(accounts)}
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
  if (usesApiKey(account)) return account.isDefault ? "Paid default" : "Paid fallback";
  if (!state.balanceNewAgents) return account.isDefault ? "Default" : "Fallback";
  return `By ${STRATEGY_LABEL[state.routingStrategy ?? "usage"].toLowerCase()}`;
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
  const input = useTextInput(theme, !busy);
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
      <Text style={text.small}>Shows which account a new agent gets. Costs nothing.</Text>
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
      <Field theme={theme} title="Model (optional)">
        {input({
          value: model,
          onChangeText: (value) => {
            setModel(value);
            setResult(null);
          },
          placeholder: "Model ID",
          label: "Optional model",
          maxLength: 200,
        })}
      </Field>
      <View style={ROW}>
        <Button theme={theme} size="small" icon="Route" label="Check routing" busy={busy} onPress={run} />
      </View>
      {!busy && result ? (
        <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
          {typeof result === "string" ? (
            <AlertText theme={theme} selectable>
              {result}
            </AlertText>
          ) : (
            <>
              <Text style={text.strong}>
                {result.selected ? `Next agent · ${result.selected}` : "No available account"}
              </Text>
              {keyedTextRows(result.reasons, ({ label, reason }) => JSON.stringify([label, reason])).map(
                ({ key, row: { label, reason } }) => {
                  const line = [text.muted, label === result.selected && { color: theme.colors.foreground }];
                  return (
                    <View key={key} style={{ flexDirection: "row", gap: 12 }}>
                      <Text style={[line, { flex: 1 }]}>{label}</Text>
                      <Text style={[line, { flexShrink: 1, textAlign: "right" }]}>{reason}</Text>
                    </View>
                  );
                },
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
    <View style={{ flexDirection: "row", paddingHorizontal: 13, paddingBottom: 2, gap: 6 }}>
      <Text style={[text.small, { flex: 1 }]}>Account</Text>
      <Text style={[text.small, { width: 74 }]}>Status</Text>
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
          : account.pace?.gated
            ? "Held back"
            : "Ready"
      : account.status === "limited"
        ? "Limited"
        : account.status === "checking"
          ? "Checking"
          : "Signed out";
  const reset = stats.reset ? formatResetIn(new Date(stats.reset).toISOString()) : null;
  const room = stats.room === null ? "–" : `${Math.max(stats.room > 0 ? 1 : 0, Math.round(stats.room))}%`;
  const cost = stats.cost === null ? "–" : formatUsd(stats.cost);
  const alert = stats.forecast ?? stats.waste;
  // A narrow row breaks between these, not inside one.
  const details = [compact && reset && `Resets ${reset}`, compact && stats.cost !== null && `${cost} spent`, alert]
    .filter(Boolean)
    .join(" ·\n")
    .split("\n");
  const palette = quotaPalette(theme.colors.surface1);
  const [focused, setFocused] = useState(false);
  const statusColor =
    account.status === "limited"
      ? (palette?.critical ?? theme.colors.foreground)
      : stats.stale || status === "Held back" || account.status === "signed_out"
        ? (palette?.warn ?? theme.colors.foreground)
        : next
          ? theme.colors.statusSuccess
          : theme.colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      aria-expanded={open}
      onPress={toggle}
      onFocus={(event) => setFocused(focusVisible(event))}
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
        borderWidth: 1,
        borderRadius: RADIUS.card,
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
          <View style={{ width: 74, alignItems: "flex-start" }}>
            <Badge theme={theme} label={status} tone="inverse" />
          </View>
        ) : (
          <Text numberOfLines={1} style={[text.small, { width: 74, color: statusColor }]}>
            {status}
          </Text>
        )}
        <Text style={[text.small, { fontVariant: NUMERALS, width: 50, textAlign: "right" }]}>{room}</Text>
        {!compact ? (
          <>
            <Text style={[text.small, { width: 85, textAlign: "right" }]}>{reset ?? "–"}</Text>
            <Text style={[text.small, { fontVariant: NUMERALS, width: 83, textAlign: "right" }]}>{cost}</Text>
            <Text style={[text.small, { width: 105, textAlign: "right" }]}>
              {usesApiKey(account) || account.family === "pi"
                ? "–"
                : `${account.priority ?? "–"} / ${account.weight ?? 1}×`}
            </Text>
          </>
        ) : null}
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
      </View>
      {details[0] ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 3, marginTop: 2 }}>
          {details.map((detail) => (
            <Text key={detail} style={text.small}>
              {detail}
            </Text>
          ))}
        </View>
      ) : null}
    </Pressable>
  );
}
