import { type PluginScreenProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { type Dispatch, type SetStateAction, useState } from "react";
import { Text, View } from "react-native";
import { formatDay, formatUsd, usesApiKey } from "../../shared/format";
import { type AccountView, CloudProjectSchema, CloudRegionSchema, FAMILY_LABEL, PlanSchema } from "../../shared/model";
import { billingFor, discoverVertex, setPlan } from "../../shared/planning";
import { preferences } from "../../shared/preferences";
import { listOf } from "../../shared/text";
import { NUMERALS, quotaColor, quotaPalette } from "../colors";
import { alertOptions } from "../settings/settings-screen";
import { describe, type ZeroSubStore } from "../store";
import { Button, Card, ErrorText, ROW, Track, useText } from "../ui";
import { Field, formActions, useSave, useTextInput } from "./form";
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
  const [result, setResult] = useState<string[]>([]);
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
          ? "Enter a region such as us-central1."
          : null;
  const [error, setError] = useState<string | null>(null);
  const input = useTextInput(theme, !busy);
  async function discover() {
    if (invalid || busy || !target.project || !target.region) return;
    setError(null);
    setBusy(true);
    setResult([]);
    try {
      const rows = await store.rpc(discoverVertex, target);
      setResult([
        `${target.project} · ${target.region}`,
        ...(rows.length
          ? rows.map((row) => `${row.name} · ${row.endpoint} · ${row.traffic}% traffic`)
          : ["No deployments · publisher models can still be available"]),
      ]);
    } catch (error) {
      setError(describe(error));
    } finally {
      setBusy(false);
    }
  }
  /** Lines of "name · details", the name standing out. */
  const lines = (rows: string[]) => (
    <View style={{ gap: 6 }}>
      {keyedTextRows(rows, (row) => row).map(({ key, row }) => {
        const split = row.indexOf(" · ");
        return (
          <Text key={key} selectable style={text.muted}>
            <Text style={{ color: theme.colors.foreground }}>{row.slice(0, split)}</Text>
            {row.slice(split)}
          </Text>
        );
      })}
    </View>
  );
  return (
    <Card theme={theme}>
      {actions.length ? <Text style={text.heading}>Next actions</Text> : null}
      {actions.length ? lines(actions) : null}
      <View style={ROW}>
        <Button
          theme={theme}
          size="small"
          icon={vertex ? "X" : "Search"}
          label={vertex ? "Hide Vertex AI" : "Discover Vertex AI models"}
          expanded={vertex}
          onPress={() => setVertex(!vertex)}
        />
      </View>
      {vertex ? (
        <>
          <Text style={text.small}>
            Lists regional deployments and traffic shares. To use publisher models, add a Vertex AI account under
            Claude, Antigravity or Pi.
          </Text>
          {choices.length || accountId ? (
            <SettingsCard>
              <SettingsSelect
                label="Account"
                value={accountId}
                disabled={busy}
                options={[
                  { value: "", label: "Host gcloud" },
                  ...choices.map((a) => ({ value: a.id, label: `${a.label} · ${FAMILY_LABEL[a.family]}` })),
                ]}
                onValueChange={(id) => {
                  select(id);
                  setError(null);
                  setResult([]);
                }}
              />
            </SettingsCard>
          ) : (
            <Text style={text.small}>Uses the host's active gcloud login.</Text>
          )}
          <Field theme={theme} title="Google Cloud project ID">
            {input({
              value: selected?.vertex?.project ?? project,
              onChangeText: (value) => {
                setProject(value);
                setError(null);
                setResult([]);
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
                setResult([]);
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
              icon="Search"
              busy={busy}
              disabled={!!invalid || !target.project || !target.region}
              onPress={() => void discover()}
            />
          </View>
          <ErrorText theme={theme} error={invalid || error} />
          {result.length ? <View accessibilityLiveRegion="polite">{lines(result)}</View> : null}
        </>
      ) : null}
    </Card>
  );
}

const rates = { input: "Input", cachedInput: "Cached input", cacheWrite: "Cache writes", output: "Output" } as const;

/** Which fields to fix, in the form's own wording. */
function planHint(keys: string[], api: boolean): string {
  if (!api) return "Enter a real date (YYYY-MM-DD).";
  const names: Record<string, string> = {
    usd: "monthly budget",
    day: "rollover day (1–31)",
    time: "time (HH:MM)",
    zone: "time zone name",
    input: "input rate",
    cachedInput: "cached input rate",
    cacheWrite: "cache write rate",
    output: "output rate",
  };
  return `Enter the ${listOf([...new Set(keys)].map((key) => names[key] ?? key))}.`;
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
  const fields = (entries: ReadonlyArray<readonly [key: string, label: string, placeholder?: string]>) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      {entries.map(([key, label, placeholder]) => (
        <View key={key} style={{ flexGrow: 1, flexBasis: "40%", minWidth: 140 }}>
          <Field theme={theme} title={label}>
            {input({
              value: shown?.[key] ?? "",
              onChangeText: (value) => {
                setValues((old) => ({ ...old, [key]: value }));
                setError(null);
              },
              placeholder: placeholder ?? "",
              label,
              maxLength: 64,
              numeric: !placeholder,
            })}
          </Field>
        </View>
      ))}
    </View>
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
  const unmet = parsedPlan.error?.issues.map(({ path }) => String(path[0])) ?? [];
  // What was typed wrong comes before what's still empty, and in red.
  const wrong = unmet.filter((key) => shown?.[key]?.trim());
  const typo = wrong.length ? planHint(wrong, api) : null;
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
    <View style={{ gap: values ? 12 : 8 }}>
      {expanded && !usesApiKey(account) && settings.status === "ready" ? (
        <SettingsCard>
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
        </SettingsCard>
      ) : null}
      {plan?.kind === "budget" ? (
        <View style={{ gap: 8 }}>
          <Text style={[text.small, { fontVariant: NUMERALS }]}>
            Est. {formatUsd(Math.abs(Math.round(plan.usd * 100) - spentCents) / 100)}{" "}
            {spentCents > Math.round(plan.usd * 100) ? "over budget" : "left in budget"}
            {expanded ? ` · ${formatUsd(spent)} of ${formatUsd(plan.usd)} spent` : ""}
          </Text>
          <Track
            theme={theme}
            fills={[
              [
                (spent * 100) / plan.usd,
                spentCents >= Math.round(plan.usd * 100)
                  ? (palette?.critical ?? theme.colors.statusDanger)
                  : quotaColor(palette, (spent * 90) / plan.usd, theme.colors.foreground),
                1,
              ],
            ]}
          />
          {expanded ? (
            <Text style={text.small}>
              Local estimate only. Set spending limits with the provider. Resets on day {plan.day} at {plan.time}{" "}
              {plan.zone}
            </Text>
          ) : null}
          {account.uncounted ? (
            <Text style={[text.small, { color: text.warning.color }]}>
              {account.uncounted} unmeasured turn{account.uncounted === 1 ? "" : "s"}
            </Text>
          ) : null}
        </View>
      ) : renewal ? (
        <Text style={text.small}>
          {renewal.title ?? (renewal.estimated ? "Estimated renewal" : "Renewal")} · {formatDay(renewal.date)}
          {renewal.note ? ` · ${renewal.note}` : ""}
        </Text>
      ) : null}
      {!expanded ? null : !values ? (
        <View style={ROW}>
          <Button
            theme={theme}
            size="small"
            icon={api ? "Wallet" : "CalendarDays"}
            label={api ? "Budget and billing cycle" : "Renewal date"}
            onPress={() => {
              setValues({});
              setError(null);
            }}
          />
        </View>
      ) : (
        <>
          {api ? (
            <>
              {fields([
                ["usd", "Monthly budget (USD)"],
                ["day", "Rollover day (1–31)"],
                ["time", "Local time (HH:MM)"],
                ["zone", "Time zone", "Asia/Singapore"],
              ])}
              <Text style={text.small}>
                A shorter month rolls over on its last day. Rates are USD per million tokens, for every model's future
                usage. Only measured turns in this cycle count, from setup on. A reminder appears at 80%.
              </Text>
              {fields(Object.entries(rates))}
            </>
          ) : (
            <>
              {fields([["date", "Renewal (YYYY-MM-DD)"]])}
              <SettingsCard>
                <SettingsSwitch
                  label="Estimated date"
                  disabled={saving}
                  value={shown?.estimated === "true"}
                  onValueChange={(value) => setValues({ ...values, estimated: String(value) })}
                />
              </SettingsCard>
            </>
          )}
          <ErrorText theme={theme} error={error || typo} />
          {!error && !saving && !canSave && !typo ? (
            <Text style={text.small}>{parsedPlan.success ? "No changes yet." : planHint(unmet, api)}</Text>
          ) : null}
          {formActions(theme, {
            onCancel: () => setValues(undefined),
            saving,
            extra: plan ? (
              <Button
                theme={theme}
                label="Clear"
                tooltip={api ? "Remove the budget and its rates" : "Remove the renewal date"}
                tooltipAlign="end"
                disabled={saving}
                onPress={() => submit(true)}
              />
            ) : null,
            label: "Save",
            disabled: !canSave,
            onPress: () => submit(false),
          })}
        </>
      )}
    </View>
  );
}
