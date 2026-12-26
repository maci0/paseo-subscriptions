import { type PluginScreenProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { type Dispatch, type SetStateAction, useState } from "react";
import { Text, View } from "react-native";
import { formatUsd, usesApiKey } from "../../shared/format";
import { type AccountView, CloudProjectSchema, CloudRegionSchema, PlanSchema } from "../../shared/model";
import { billingFor, discoverVertex, setPlan } from "../../shared/planning";
import { preferences } from "../../shared/preferences";
import { MONO, quotaColor, quotaPalette } from "../colors";
import { alertOptions } from "../settings/settings-screen";
import { describe, type ZeroSubStore } from "../store";
import { Button, Card, ErrorText, RADIUS, ROW, useText } from "../ui";
import { Field, useSave, useTextInput } from "./form";
import { keyedTextRows } from "./text-rows";

type Props = { theme: PluginScreenProps["theme"]; store: ZeroSubStore };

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
  const target = {
    project: selected?.vertex?.project ?? project.trim(),
    region: region.trim(),
    ...(accountId && { accountId }),
  };
  const invalid =
    accountId && !selected
      ? "Choose an available account."
      : target.project && !CloudProjectSchema.safeParse(target.project).success
        ? "Enter a Google Cloud project ID or number."
        : target.region && !CloudRegionSchema.safeParse(target.region).success
          ? "Choose a region such as us-central1."
          : null;
  const [error, setError] = useState<string | null>(null);
  const input = useTextInput(theme, !busy);
  async function discover() {
    if (invalid || busy || !target.project || !target.region) return;
    setError(null);
    setBusy(true);
    setResult("");
    try {
      const rows = await store.rpc(discoverVertex, target);
      setResult(
        `${target.project} · ${target.region}\n${rows.map((row) => `${row.name} · ${row.endpoint} · ${row.traffic}% traffic`).join("\n") || "No deployments in this region. Publisher models can still be available."}`,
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
      <View style={ROW}>
        <Button
          theme={theme}
          size="small"
          label={vertex ? "Hide Vertex AI" : "Discover Vertex AI models"}
          expanded={vertex}
          onPress={() => setVertex(!vertex)}
        />
      </View>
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
            <Text style={text.small}>Uses the host's active gcloud login.</Text>
          )}
          <Field theme={theme} title="Google Cloud project ID">
            {input({
              value: selected?.vertex?.project ?? project,
              onChangeText: (value) => {
                setProject(value);
                setError(null);
                setResult("");
              },
              placeholder: "my-project",
              label: "Google Cloud project ID",
              maxLength: 30,
              locked: Boolean(selected),
            })}
          </Field>
          <Field theme={theme} title="Region">
            {input({
              value: region,
              onChangeText: (value) => {
                setRegion(value);
                setError(null);
                setResult("");
              },
              placeholder: "us-central1",
              label: "Region",
              maxLength: 40,
            })}
          </Field>
          <View style={ROW}>
            <Button
              theme={theme}
              size="small"
              label="List deployments"
              busy={busy}
              disabled={!!invalid || !target.project || !target.region}
              onPress={() => void discover()}
            />
          </View>
          <ErrorText theme={theme} error={invalid || error} />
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

/** Which fields to fix, in the form's own wording. */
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
  const missing = new Set<string>();
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "");
    const name = names[key];
    if (name) missing.add(name);
  }
  if (!missing.size) return api ? "Check every field." : "Enter a renewal date as YYYY-MM-DD.";
  return `Enter ${[...missing].join(", ")}.`;
}

export type PlanDraft = Record<string, string>;

export function AccountPlan({
  theme,
  store,
  account,
  expanded,
  values,
  setValues,
}: Props & {
  account: AccountView;
  expanded: boolean;
  /** What's typed in its form, while that's open. The card keeps it, and stays in a filtered list meanwhile. */
  values: PlanDraft | undefined;
  setValues: Dispatch<SetStateAction<PlanDraft | undefined>>;
}) {
  const text = useText(theme);
  const toast = useToast();
  const { saving, error, setError, save } = useSave(store);
  const input = useTextInput(theme, !saving);
  const settings = useSettings(preferences);
  const plan = account.planSettings;
  const renewal = billingFor(account);
  const palette = quotaPalette(theme.colors.surface1);
  const spent = account.spent ?? 0;
  // Money is compared in whole cents: accumulated float charges can sit a hair over the budget
  // while displaying "$0.00 over budget".
  const spentCents = Math.round(spent * 100);
  const api = account.auth === "api";
  if (account.family === "pi" || (api && account.family !== "codex" && account.family !== "claude")) return null;
  // Fields not edited here show, and send, what's saved by now.
  const shown: PlanDraft | undefined = values && {
    day: "1",
    time: "00:00",
    zone: "UTC",
    ...Object.fromEntries(Object.entries(plan ?? {}).map(([key, value]) => [key, String(value)])),
    ...values,
  };
  const field = (key: string, label: string, numeric = true) => (
    <Field key={key} theme={theme} title={label}>
      {input({
        value: shown?.[key] ?? "",
        onChangeText: (value) => {
          setValues((old) => ({ ...old, [key]: value }));
          setError(null);
        },
        placeholder: "",
        label,
        maxLength: 64,
        numeric,
      })}
    </Field>
  );
  function number(key: string) {
    return shown?.[key]?.trim() ? Number(shown[key]) : NaN;
  }
  const parsedPlan = PlanSchema.safeParse(
    api
      ? {
          kind: "budget",
          usd: number("usd"),
          day: number("day"),
          time: shown?.time?.trim(),
          zone: shown?.zone,
          input: number("input"),
          cachedInput: number("cachedInput"),
          cacheWrite: number("cacheWrite"),
          output: number("output"),
        }
      : { kind: "renewal", date: shown?.date?.trim(), estimated: shown?.estimated === "true" },
  );
  const canSave = parsedPlan.success && JSON.stringify(parsedPlan.data) !== JSON.stringify(plan ?? null);
  const submit = (clear: boolean) => {
    if (!clear && !canSave) return;
    void save(
      () => store.rpc(setPlan, { accountId: account.id, plan: !clear && parsedPlan.success ? parsedPlan.data : null }),
      () => {
        toast.show(`${account.label}: ${clear ? "cleared" : "saved"}`, { variant: "success" });
        setValues(undefined);
      },
    );
  };
  return (
    <View style={{ gap: 8 }}>
      {plan?.kind === "budget" ? (
        <View style={{ gap: 4 }}>
          <Text style={[text.small, { fontFamily: MONO }]}>
            Est. {formatUsd(Math.abs(Math.round(plan.usd * 100) - spentCents) / 100)}{" "}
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
          {account.uncounted ? (
            <Text style={text.warning}>
              {account.uncounted} unmeasured turn{account.uncounted === 1 ? "" : "s"}
            </Text>
          ) : null}
        </View>
      ) : renewal ? (
        <Text style={text.small}>
          {renewal.title ?? (renewal.estimated ? "Estimated renewal" : "Renewal")} · {renewal.date}
          {renewal.note ? ` · ${renewal.note}` : ""}
        </Text>
      ) : null}
      {expanded && !usesApiKey(account) && settings.status === "ready" ? (
        <SettingsSelect
          label="Usage alert"
          options={[{ value: "", label: "Default" }, ...alertOptions]}
          value={String(settings.values.usageAlerts?.[account.id] ?? "")}
          disabled={settings.saving}
          error={settings.saveError}
          onValueChange={(value) => {
            const usageAlerts = { ...settings.values.usageAlerts };
            if (value) usageAlerts[account.id] = Number(value);
            else delete usageAlerts[account.id];
            void settings.save({ ...settings.values, usageAlerts }, settings.revision);
          }}
        />
      ) : null}
      {!expanded ? null : !values ? (
        <Button
          theme={theme}
          size="small"
          label={api ? "Budget and billing cycle" : "Renewal date"}
          onPress={() => {
            setValues({});
            setError(null);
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
                disabled={saving}
                value={shown?.estimated === "true"}
                onValueChange={(value) => setValues({ ...values, estimated: String(value) })}
              />
            </>
          )}
          <ErrorText theme={theme} error={error} />
          <View style={ROW}>
            <Button
              theme={theme}
              label={api ? "Save budget and estimate" : "Save renewal date"}
              disabled={!canSave}
              busy={saving}
              onPress={() => submit(false)}
            />
            <Button theme={theme} label="Cancel" disabled={saving} onPress={() => setValues(undefined)} />
            {plan ? (
              <Button
                theme={theme}
                label={api ? "Clear budget and estimate" : "Clear renewal date"}
                disabled={saving}
                onPress={() => submit(true)}
              />
            ) : null}
          </View>
          {!error && !saving && !canSave ? (
            <Text style={text.small}>{parsedPlan.success ? "No changes." : planHint(parsedPlan.error, api)}</Text>
          ) : null}
        </>
      )}
    </View>
  );
}
