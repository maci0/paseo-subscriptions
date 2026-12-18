import { type PluginScreenProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsSelect, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { formatUsd } from "../../shared/format";
import { type AccountView, type Plan, PlanSchema, CloudProjectSchema, CloudRegionSchema } from "../../shared/model";
import { discoverVertex, setPlan } from "../../shared/planning";
import { preferences } from "../../shared/preferences";
import { alertOptions } from "../settings/settings-screen";
import { MONO, quotaColor, quotaPalette } from "../colors";
import { describe, type ZeroSubStore } from "../store";
import { AlertText, Button, Card, RADIUS, useText } from "../ui";
import { keyedTextRows } from "./text-rows";

type Props = { theme: PluginScreenProps["theme"]; store: ZeroSubStore };

function Field({
  theme,
  label,
  value,
  change,
  editable,
  numeric,
}: Pick<Props, "theme"> & {
  label: string;
  value: string;
  change(value: string): void;
  editable?: boolean;
  numeric?: boolean;
}) {
  const text = useText(theme);
  return (
    <View style={{ gap: 4 }}>
      <Text style={text.muted}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={change}
        editable={editable}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={numeric ? "numbers-and-punctuation" : undefined}
        style={{
          color: theme.colors.foreground,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: RADIUS.field,
          padding: 8,
        }}
      />
    </View>
  );
}

export function Planning({
  theme,
  store,
  actions,
  accounts = [],
}: Props & { actions: string[]; accounts?: AccountView[] }) {
  const text = useText(theme);
  const [vertex, setVertex] = useState(false);
  const [project, setProject] = useState("");
  const [region, setRegion] = useState("us-central1");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const choices = accounts.filter((a) => a.vertex && !a.disabled && a.status !== "signed_out");
  const [accountId, select] = useState("");
  const selected = choices.find((a) => a.id === accountId);
  const input = {
    project: selected?.vertex?.project ?? project.trim(),
    region: region.trim(),
    ...(accountId && { accountId }),
  };
  const invalid =
    accountId && !selected
      ? "Choose an available account."
      : input.project && !CloudProjectSchema.safeParse(input.project).success
        ? "Enter a Google Cloud project ID or number."
        : input.region && !CloudRegionSchema.safeParse(input.region).success
          ? "Choose a region such as us-central1."
          : null;
  const [error, setError] = useState<string | null>(null);
  async function discover() {
    if (invalid || busy || !input.project || !input.region) return;
    setError(null);
    setBusy(true);
    setResult("");
    try {
      const rows = await store.rpc(discoverVertex, input);
      setResult(
        `${input.project} · ${input.region}\n${rows.map((row) => `${row.name} · ${row.endpoint} · ${row.traffic}% traffic`).join("\n") || "No deployments in this region. Publisher models can still be available."}`,
      );
    } catch (error) {
      setError(describe(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card theme={theme}>
      {actions.length ? <Text style={text.heading}>Next actions</Text> : null}
      {keyedTextRows(actions, (action) => action).map(({ key, row: action }) => (
        <Text key={key} style={text.body}>
          {action}
        </Text>
      ))}
      <Button
        theme={theme}
        label={vertex ? "Hide Vertex AI" : "Discover Vertex AI models"}
        expanded={vertex}
        onPress={() => setVertex(!vertex)}
      />
      {vertex ? (
        <>
          <Text style={text.muted}>
            Lists regional deployments and traffic shares. To use publisher models, add a Vertex AI account under
            Claude, Antigravity or Pi.
          </Text>
          {choices.length || accountId ? (
            <SettingsSelect
              label="Google Cloud account"
              value={accountId}
              disabled={busy}
              options={[
                { value: "", label: "Host gcloud login" },
                ...choices.map((a) => ({ value: a.id, label: `${a.label} · ${a.family}` })),
              ]}
              onValueChange={(id) => {
                select(id);
                setError(null);
                setResult("");
              }}
            />
          ) : (
            <Text style={text.small}>Uses the host’s active gcloud login.</Text>
          )}
          <Field
            theme={theme}
            label="Google Cloud project ID"
            value={selected?.vertex?.project ?? project}
            editable={!busy && !selected}
            change={(value) => {
              setProject(value);
              setError(null);
              setResult("");
            }}
          />
          <Field
            theme={theme}
            label="Region"
            value={region}
            editable={!busy}
            change={(value) => {
              setRegion(value);
              setError(null);
              setResult("");
            }}
          />
          <Button
            theme={theme}
            label="List deployments"
            busy={busy}
            disabled={!!invalid || !input.project || !input.region}
            onPress={() => void discover()}
          />
          {invalid || error ? (
            <AlertText theme={theme} tone="danger">
              {invalid || error}
            </AlertText>
          ) : null}
          {result ? (
            <Text selectable accessibilityLiveRegion="polite" style={text.body}>
              {result}
            </Text>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}

const rates = { input: "Input", cachedInput: "Cached input", cacheWrite: "Cache writes", output: "Output" } as const;

/** Which fields to fix, in the form's own wording, instead of a bare "Fill fields." */
function planHint(error: { issues: Array<{ path: readonly PropertyKey[] }> }, api: boolean): string {
  const names: Record<string, string> = {
    usd: "monthly budget",
    day: "rollover day (1–31)",
    time: "time (HH:MM)",
    zone: "time zone name",
    input: "input rate",
    cachedInput: "cached input rate",
    cacheWrite: "cache writes rate",
    output: "output rate",
    date: "renewal date (YYYY-MM-DD)",
  };
  const shown = new Set<string>();
  const missing: string[] = [];
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "");
    const name = names[key];
    if (name && !shown.has(name)) {
      shown.add(name);
      missing.push(name);
    }
  }
  if (!missing.length) return api ? "Check every field." : "Enter a renewal date as YYYY-MM-DD.";
  return `Enter: ${missing.join("; ")}.`;
}

export function AccountPlan({ theme, store, account, expanded }: Props & { account: AccountView; expanded: boolean }) {
  const text = useText(theme);
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const settings = useSettings(preferences);
  const plan = account.planSettings;
  const renewal = plan?.kind === "renewal" ? plan : account.billing;
  const palette = quotaPalette(theme.colors.surface1);
  const spent = account.spent ?? 0;
  // Money is compared in whole cents: accumulated float charges can sit a hair over the budget
  // while displaying "$0.00 over budget".
  const spentCents = Math.round(spent * 100);
  const api = account.auth === "api";
  if (account.family === "pi" || (api && account.family !== "codex" && account.family !== "claude")) return null;
  const field = (key: string, label: string, numeric = true) => (
    <Field
      key={key}
      theme={theme}
      label={label}
      value={values[key] ?? ""}
      editable={!busy}
      numeric={numeric}
      change={(value) => {
        setValues((old) => ({ ...old, [key]: value }));
        setError("");
      }}
    />
  );
  function number(key: string) {
    return values[key]?.trim() ? Number(values[key]) : NaN;
  }
  const parsedPlan = PlanSchema.safeParse(
    api
      ? {
          kind: "budget",
          usd: number("usd"),
          day: number("day"),
          time: values.time?.trim(),
          zone: values.zone,
          input: number("input"),
          cachedInput: number("cachedInput"),
          cacheWrite: number("cacheWrite"),
          output: number("output"),
        }
      : { kind: "renewal", date: values.date?.trim(), estimated: values.estimated === "true" },
  );
  const canSave = parsedPlan.success && JSON.stringify(parsedPlan.data) !== JSON.stringify(plan ?? null);
  async function save(clear: boolean) {
    if (!clear && !canSave) return;
    setBusy(true);
    setError("");
    try {
      let next: Plan | null = null;
      if (!clear) {
        const parsed = parsedPlan;
        if (!parsed.success) throw new Error(api ? "Enter budget, cycle, rates." : "Enter YYYY-MM-DD.");
        next = parsed.data;
      }
      await store.rpc(setPlan, { accountId: account.id, plan: next });
      await store.refresh();
      toast.show(`${account.label}: ${clear ? "cleared" : "saved"}`, { variant: "success" });
      setEditing(false);
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 8 }}>
      {plan?.kind === "budget" ? (
        <View style={{ gap: 4 }}>
          <Text style={[text.small, { fontFamily: MONO }]}>
            Est. ${(Math.abs(Math.round(plan.usd * 100) - spentCents) / 100).toFixed(2)}{" "}
            {spentCents > Math.round(plan.usd * 100) ? "over budget" : "left in budget"}
            {expanded ? ` · ${formatUsd(spent)} of ${formatUsd(plan.usd)} spent` : ""}
          </Text>
          <View style={{ height: 8, borderRadius: RADIUS.bar, backgroundColor: theme.colors.surface2 }}>
            <View
              style={{
                height: 8,
                borderRadius: RADIUS.bar,
                width: `${Math.min(100, (spent * 100) / plan.usd)}%`,
                backgroundColor:
                  spentCents >= Math.round(plan.usd * 100)
                    ? (palette?.critical ?? theme.colors.statusDanger)
                    : quotaColor(palette, (spent * 90) / plan.usd, theme.colors.foreground),
              }}
            />
          </View>
          {expanded ? (
            <Text style={text.small}>
              Resets on day {plan.day} at {plan.time} {plan.zone}
            </Text>
          ) : null}
          {account.uncounted ? <Text style={text.warning}>{account.uncounted} unmeasured turns</Text> : null}
        </View>
      ) : renewal ? (
        <Text style={text.small}>
          {renewal.estimated ? "Estimated renewal" : "Renewal"} · {renewal.date}
          {account.billing?.note ? ` · ${account.billing.note}` : ""}
        </Text>
      ) : null}
      {expanded && !api && settings.status === "ready" ? (
        <SettingsSelect
          label="Usage alert"
          options={[{ value: "", label: "Default" }, ...alertOptions]}
          value={String(settings.values.usageAlerts[account.id] ?? "")}
          disabled={settings.saving}
          onValueChange={(value) => {
            const usageAlerts = { ...settings.values.usageAlerts };
            if (value) usageAlerts[account.id] = Number(value);
            else delete usageAlerts[account.id];
            void settings.save({ ...settings.values, usageAlerts }, settings.revision);
          }}
        />
      ) : null}
      {!expanded ? null : !editing ? (
        <Button
          theme={theme}
          size="small"
          label={api ? "Budget and billing cycle" : "Renewal date"}
          onPress={() => {
            setValues({
              day: "1",
              time: "00:00",
              zone: "UTC",
              ...Object.fromEntries(Object.entries(plan ?? {}).map(([key, value]) => [key, String(value)])),
            });
            setError("");
            setEditing(true);
          }}
        />
      ) : (
        <>
          {api ? (
            <>
              {field("usd", "Monthly budget (USD)")}
              {field("day", "Rollover day (1–31, capped at month end)")}
              {field("time", "Local time (HH:MM)")}
              {field("zone", "Time zone (for example Asia/Singapore)", false)}
              <Text style={text.muted}>
                Rates in USD per million tokens apply to future usage across models. Only measured turns in the current
                cycle count, starting at setup. A review reminder appears at 80%.
              </Text>
              {Object.entries(rates).map(([key, label]) => field(key, label))}
            </>
          ) : (
            <>
              {field("date", "Renewal (YYYY-MM-DD)")}
              <SettingsSwitch
                label="Estimated date"
                disabled={busy}
                value={values.estimated === "true"}
                onValueChange={(value) => setValues({ ...values, estimated: String(value) })}
              />
            </>
          )}
          {error ? (
            <AlertText theme={theme} tone="danger">
              {error}
            </AlertText>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Button
              theme={theme}
              label={api ? "Save budget and estimate" : "Save renewal date"}
              disabled={!canSave}
              busy={busy}
              onPress={() => void save(false)}
            />
            <Button theme={theme} label="Cancel" disabled={busy} onPress={() => setEditing(false)} />
            {plan ? (
              <Button
                theme={theme}
                label={api ? "Clear budget and estimate" : "Clear renewal date"}
                disabled={busy}
                onPress={() => void save(true)}
              />
            ) : null}
          </View>
          {!error && !busy && !canSave ? (
            <Text style={text.small}>{parsedPlan.success ? "No changes." : planHint(parsedPlan.error, api)}</Text>
          ) : null}
        </>
      )}
    </View>
  );
}
