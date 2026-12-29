import { usePaseo } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { modelsError } from "../../shared/format";
import { FAMILY_LABEL, MODEL_FALLBACK_FAMILIES, OPENCODE_LABEL, OPENCODE_PROVIDER } from "../../shared/model";
import { MAX_MODEL_FALLBACKS, type ModelFallbackRule, type Preferences } from "../../shared/preferences";
import { describe } from "../store";

interface CatalogModel {
  id: string;
  label: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  thinkingOptions?: Array<{ id: string; label: string; isDefault?: boolean }>;
}

// Paseo lists its own "Default" thinking option, which sends no variant: the same as "Model default".
const pickable = (options: CatalogModel["thinkingOptions"]) =>
  (options ?? []).filter((option) => !(option.isDefault && option.id === "default"));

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
      label="Fork Claude chats to"
      hint={
        values.claudeForkDestination === "opencode"
          ? "Applies when every Claude account is out. OpenCode runs this host's permission policy, so Build can edit files and run shell commands without asking. That can allow more than Claude does."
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
 * OpenCode model and thinking option from this host's catalog. Always visible/editable: a hand
 * "Continue on OpenCode" uses them in every state; the automatic fork uses them when its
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
  if (catalog.status !== "ready") return noModels(catalog, "OpenCode model");

  const hostDefault = catalog.models.find((entry) => entry.isDefault);
  const saved = values.forkOpenCodeModel
    ? catalog.models.find((entry) => entry.id === values.forkOpenCodeModel)
    : undefined;
  // Use the saved model or the host's marked default. Never guess.
  const model = values.forkOpenCodeModel ? saved : hostDefault;
  // A "default" saved from Paseo's own Default option means Model default.
  const thinking = values.forkOpenCodeThinking === "default" ? "" : values.forkOpenCodeThinking;
  return (
    <SettingsCard>
      <SettingsSelect
        label="OpenCode model"
        hint={
          !hostDefault && !values.forkOpenCodeModel
            ? "This host marks no OpenCode default; pick a model."
            : "For “Continue on OpenCode” in the account menu and for automatic forks."
        }
        error={
          values.forkOpenCodeModel && !saved ? "That model is no longer in this host's catalog; pick another." : null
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
              ? "How hard the model thinks on the fork. “Model default” leaves it to the model."
              : `How hard the host default, “${model.label}”, thinks on the fork. “Model default” leaves it to the model.`
        }
        value={thinking}
        options={[
          { label: "Model default", value: "" },
          ...pickable(model?.thinkingOptions).map((option) => ({ label: option.label, value: option.id })),
        ]}
        disabled={saving || !model}
        onValueChange={(forkOpenCodeThinking) => onSave({ forkOpenCodeThinking })}
      />
    </SettingsCard>
  );
}

function useCatalog(provider: string) {
  const paseo = usePaseo();
  const [loaded, setLoaded] = useState<{ paseo: typeof paseo; provider: string; catalog: Catalog } | null>(null);
  useEffect(() => {
    let live = true;
    const publish = (catalog: Catalog) => {
      if (live) setLoaded({ paseo, provider, catalog });
    };
    paseo.providers
      .listModels(provider)
      // Missing and empty model lists both offer no choices.
      .then((result) => {
        if (result.error) publish({ status: "error", message: describe(result.error) });
        else publish(result.models?.length ? { status: "ready", models: result.models } : { status: "empty" });
      })
      .catch((error: unknown) => publish({ status: "error", message: describe(error) }));
    return () => {
      live = false;
    };
  }, [paseo, provider]);

  return loaded?.paseo === paseo && loaded.provider === provider ? loaded.catalog : { status: "loading" as const };
}

export function ModelFallback({
  rules,
  save,
  saving,
}: {
  rules: readonly ModelFallbackRule[];
  save(value: ModelFallbackRule[]): void;
  saving: boolean;
}) {
  const [provider, setProvider] = useState<ModelFallbackRule["provider"] | "">(rules[0]?.provider ?? "");
  return (
    <View style={{ gap: 12 }}>
      <SettingsCard>
        {rules.length === 0 ? (
          <SettingsRow label="Saved backups" hint="Off" />
        ) : (
          rules.map((rule) => (
            <SettingsAction
              key={`${rule.provider}:${rule.from}`}
              label="Saved backup"
              hint={`${FAMILY_LABEL[rule.provider]} · ${rule.from}\u00a0→ ${rule.to}`}
              actionLabel="Remove"
              disabled={saving}
              onPress={() => save(rules.filter((r) => !(r.provider === rule.provider && r.from === rule.from)))}
            />
          ))
        )}
        <SettingsSelect<ModelFallbackRule["provider"] | "">
          label="Backup provider"
          hint="With auto-switching on, for new agents whose model is&nbsp;unavailable. Rules can chain."
          value={provider}
          disabled={saving}
          options={[
            { value: "", label: "None" },
            ...MODEL_FALLBACK_FAMILIES.map((value) => ({ value, label: FAMILY_LABEL[value] })),
          ]}
          onValueChange={setProvider}
        />
      </SettingsCard>
      {provider ? <ModelPair key={provider} provider={provider} rules={rules} save={save} saving={saving} /> : null}
    </View>
  );
}

/** The row shown while a provider has no models to pick from. */
const noModels = (catalog: Catalog, label = "Models", hint = "This provider has no selectable models.") => (
  <SettingsCard>
    <SettingsRow
      label={label}
      hint={catalog.status === "loading" ? "Loading models…" : catalog.status === "error" ? undefined : hint}
      error={catalog.status === "error" ? modelsError("Couldn't load models", catalog.message) : null}
    />
  </SettingsCard>
);

function ModelPair({
  provider,
  rules,
  save,
  saving,
}: {
  provider: ModelFallbackRule["provider"];
  rules: readonly ModelFallbackRule[];
  save(value: ModelFallbackRule[]): void;
  saving: boolean;
}) {
  const catalog = useCatalog(provider);
  const initial = rules.find((r) => r.provider === provider) ?? null;
  const [from, setFrom] = useState(initial?.from ?? "");
  const [to, setTo] = useState(initial?.to ?? "");
  const options =
    catalog.status === "ready"
      ? catalog.models
          .filter((model) => model.isSelectable !== false && model.id !== "default")
          .map((model) => ({ value: model.id, label: model.label }))
      : [];
  if (options.length < 2)
    return noModels(
      catalog,
      undefined,
      options.length ? "A backup requires two selectable models. Choose another provider." : undefined,
    );

  const available = (id: string) => options.some((option) => option.value === id);
  const choices = (id: string, exclude = "") => [
    { value: "", label: "Choose a model" },
    ...(id && !available(id) ? [{ value: id, label: `${id} (unavailable)` }] : []),
    ...options.filter((option) => option.value !== exclude),
  ];
  const replaces = rules.some((r) => r.provider === provider && r.from === from);
  const unchanged = rules.some((r) => r.provider === provider && r.from === from && r.to === to);
  const full = !replaces && rules.length >= MAX_MODEL_FALLBACKS;
  return (
    <SettingsCard>
      <SettingsSelect
        label="Requested model"
        value={from}
        options={choices(from)}
        disabled={saving}
        onValueChange={(value) => {
          setFrom(value);
          if (value === to) setTo("");
        }}
      />
      <SettingsSelect
        label="Use instead"
        value={to}
        options={choices(to, from)}
        disabled={saving}
        onValueChange={setTo}
      />
      <SettingsAction
        label={replaces ? "Update model pair" : "Add model pair"}
        actionLabel="Save"
        disabled={saving || full || unchanged || from === to || !available(from) || !available(to)}
        onPress={() =>
          save([...rules.filter((r) => !(r.provider === provider && r.from === from)), { provider, from, to }])
        }
      />
    </SettingsCard>
  );
}
