import { usePaseo } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { FAMILY_LABEL, OPENCODE_LABEL, OPENCODE_PROVIDER } from "../../shared/model";
import type { Preferences } from "../../shared/preferences";

interface CatalogModel {
  id: string;
  label: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  thinkingOptions?: Array<{ id: string; label: string; isDefault?: boolean }>;
}

// Paseo 0.16 lists its own "Default" thinking option, which sends no variant: the same as "Model default".
const pickable = (options: CatalogModel["thinkingOptions"]) => (options ?? []).filter((option) => !(option.isDefault && option.id === "default"));

type Catalog =
  | { status: "loading" }
  | { status: "ready"; models: CatalogModel[] }
  | { status: "error"; message: string }
  | { status: "empty" };

/** Destination for stopped Claude chats when forking is enabled. Shown under the fork toggle. */
export function ForkDestinationRows({
  values,
  saving,
  onSave,
}: {
  values: Preferences;
  saving: boolean;
  onSave(patch: Partial<Preferences>): void;
}) {
  const destinationEnabled = !saving && values.forkOtherProvider && values.autoSwitch;
  return (
    <SettingsSelect
      label="Fork a stopped Claude chat to"
      hint={
        values.claudeForkDestination === "opencode"
          ? "Applies when every Claude account is out. OpenCode runs this host's permission policy, so Build can edit files and run shell without asking. That can allow more than Claude does."
          : "Applies when every Claude account is out. ChatGPT uses the account with the most room left."
      }
      value={values.claudeForkDestination}
      options={[
        { label: "ChatGPT", value: "codex" },
        { label: OPENCODE_LABEL, value: "opencode" },
      ]}
      disabled={!destinationEnabled}
      onValueChange={(claudeForkDestination) => onSave({ claudeForkDestination })}
    />
  );
}

/**
 * The OpenCode model and thinking option, read from this host's catalog. Always visible and editable:
 * a hand "Continue on OpenCode" uses them in every state, and the automatic fork uses them when its
 * destination is OpenCode.
 */
export function OpenCodeForkRows({
  values,
  saving,
  onSave,
}: {
  values: Preferences;
  saving: boolean;
  onSave(patch: Partial<Preferences>): void;
}) {
  const catalog = useCatalog(OPENCODE_PROVIDER);
  if (catalog.status !== "ready") {
    const hint =
      catalog.status === "loading"
        ? "Loading this host's OpenCode catalog…"
        : catalog.status === "empty"
          ? "This host's OpenCode reported no models."
          : `Couldn't read this host's OpenCode models: ${catalog.message}`;
    return <SettingsRow label="OpenCode model" hint={hint} />;
  }

  const hostDefault = catalog.models.find((entry) => entry.isDefault);
  const saved = values.forkOpenCodeModel ? catalog.models.find((entry) => entry.id === values.forkOpenCodeModel) : undefined;
  // Use the saved model or the host's marked default. Never guess.
  const model = values.forkOpenCodeModel ? saved : hostDefault;
  // A "default" saved from Paseo 0.16's own Default option means Model default.
  const thinking = values.forkOpenCodeThinking === "default" ? "" : values.forkOpenCodeThinking;
  return (
    <>
      <SettingsSelect
        label="OpenCode model"
        hint={
          values.forkOpenCodeModel && !saved
            ? "That model is no longer in this host's catalog; pick another."
            : !hostDefault && !values.forkOpenCodeModel
              ? "This host marks no OpenCode default; pick a model."
              : "Used by Continue on OpenCode in the account menu, and by the automatic fork when its destination is OpenCode."
        }
        value={values.forkOpenCodeModel}
        options={[
          ...(hostDefault ? [{ label: "Host default", value: "" }] : []),
          ...catalog.models.map((entry) => ({ label: entry.label, value: entry.id })),
        ]}
        disabled={saving}
        onValueChange={(forkOpenCodeModel) => {
          // Discard thinking options unsupported by the newly selected model.
          const next = forkOpenCodeModel ? catalog.models.find((entry) => entry.id === forkOpenCodeModel) : hostDefault;
          const keep = next?.thinkingOptions?.some((option) => option.id === thinking);
          onSave(keep ? { forkOpenCodeModel } : { forkOpenCodeModel, forkOpenCodeThinking: "" });
        }}
      />
      <SettingsSelect
        label="OpenCode thinking"
        hint={
          !model
            ? "Pick a model above to choose its thinking option."
            : values.forkOpenCodeModel
              ? "How hard the model thinks on the fork. Empty uses the model's default."
              : `How hard the host default, “${model.label}”, thinks on the fork. Empty uses the model's default.`
        }
        value={thinking}
        options={[
          { label: "Model default", value: "" },
          ...pickable(model?.thinkingOptions).map((option) => ({ label: option.label, value: option.id })),
        ]}
        disabled={saving || !model}
        onValueChange={(forkOpenCodeThinking) => onSave({ forkOpenCodeThinking })}
      />
    </>
  );
}

function useCatalog(provider: string) {
  const paseo = usePaseo();
  const [catalog, setCatalog] = useState<Catalog>({ status: "loading" });
  useEffect(() => {
    let live = true;
    paseo.providers
      .listModels(provider)
      // Missing and empty model lists both offer no choices.
      .then((result) => {
        if (!live) return;
        if (result.error) setCatalog({ status: "error", message: String(result.error) });
        else setCatalog(result.models?.length ? { status: "ready", models: result.models } : { status: "empty" });
      })
      .catch((error: unknown) => {
        if (live) setCatalog({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      live = false;
    };
  }, [paseo, provider]);

  return catalog;
}

type Rule = NonNullable<Preferences["modelFallback"]>;

export function ModelFallback({ rule, save, saving }: {
  rule: Rule | null; save(value: Rule | null): void; saving: boolean;
}) {
  const [provider, setProvider] = useState<Rule["provider"] | "">(rule?.provider ?? "");
  return <>
    <SettingsSelect label="Backup model" hint="If no account can run the requested model, new agents can use a backup on a subscription. Requires auto-switching."
      value={provider} disabled={saving} options={[
        { value: "", label: "Off" },
        ...(["claude", "codex", "antigravity"] as const).map(value => ({ value, label: FAMILY_LABEL[value] })),
      ]} onValueChange={value => {
        setProvider(value);
        if (!value && rule) save(null);
      }} />
    {provider ? <ModelPair key={provider} provider={provider} rule={rule} save={save} saving={saving} /> : null}
  </>;
}

function ModelPair({ provider, rule, save, saving }: {
  provider: Rule["provider"]; rule: Rule | null; save(value: Rule): void; saving: boolean;
}) {
  const catalog = useCatalog(provider);
  const [from, setFrom] = useState(rule?.provider === provider ? rule.from : "");
  const [to, setTo] = useState(rule?.provider === provider ? rule.to : "");
  if (catalog.status !== "ready") return <SettingsRow label="Models" hint={catalog.status === "loading" ? "Loading…" : "Couldn’t load models. Try again later."} />;
  const options = catalog.models.filter(m => m.isSelectable !== false && m.id !== "default").map(m => ({ value: m.id, label: m.label }));
  const choices = [{ value: "", label: "Choose a model" }, ...options];
  const active = rule?.provider === provider && from === rule.from && to === rule.to;
  return <>
    <SettingsSelect label="Requested model" value={from} options={choices} disabled={saving} onValueChange={value => { setFrom(value); if (value === to) setTo(""); }} />
    <SettingsSelect label="Use instead" value={to} options={choices.filter(c => !c.value || c.value !== from)} disabled={saving} onValueChange={setTo} />
    <SettingsAction label={active ? "Backup enabled" : "Enable this pair"} actionLabel="Save"
      disabled={saving || active || from === to || ![from, to].every(id => options.some(o => o.value === id))}
      onPress={() => save({ provider, from, to })} />
  </>;
}
