import { usePaseo } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { modelsError } from "../../shared/format";
import { FAMILY_LABEL, MODEL_FALLBACK_FAMILIES, OPENCODE_LABEL, OPENCODE_PROVIDER } from "../../shared/model";
import type { Preferences } from "../../shared/preferences";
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
  if (catalog.status !== "ready") {
    const hint =
      catalog.status === "loading"
        ? "Loading this host's OpenCode catalog…"
        : catalog.status === "empty"
          ? "This host's OpenCode reported no models."
          : modelsError("Couldn't read this host's OpenCode models", catalog.message);
    return (
      <SettingsCard>
        <SettingsRow label="OpenCode model" hint={hint} />
      </SettingsCard>
    );
  }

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

type Rule = NonNullable<Preferences["modelFallback"]>;

export function ModelFallback({
  rule,
  save,
  saving,
}: {
  rule: Rule | null;
  save(value: Rule | null): void;
  saving: boolean;
}) {
  const [provider, setProvider] = useState<Rule["provider"] | "">(rule?.provider ?? "");
  return (
    <View style={{ gap: 12 }}>
      <SettingsCard>
        <SettingsRow
          label="Saved backup"
          hint={rule ? `${FAMILY_LABEL[rule.provider]} · ${rule.from} → ${rule.to}` : "Off"}
        />
        {rule ? (
          <SettingsAction
            label="Remove saved backup"
            actionLabel="Remove"
            disabled={saving}
            onPress={() => save(null)}
          />
        ) : null}
        <SettingsSelect<Rule["provider"] | "">
          label="Backup provider"
          hint="For new agents whose model is unavailable. Requires auto-switching."
          value={provider}
          disabled={saving}
          options={[
            { value: "", label: "None" },
            ...MODEL_FALLBACK_FAMILIES.map((value) => ({ value, label: FAMILY_LABEL[value] })),
          ]}
          onValueChange={setProvider}
        />
      </SettingsCard>
      {provider ? <ModelPair key={provider} provider={provider} rule={rule} save={save} saving={saving} /> : null}
    </View>
  );
}

const note = (hint: string) => (
  <SettingsCard>
    <SettingsRow label="Models" hint={hint} />
  </SettingsCard>
);

function ModelPair({
  provider,
  rule,
  save,
  saving,
}: {
  provider: Rule["provider"];
  rule: Rule | null;
  save(value: Rule): void;
  saving: boolean;
}) {
  const catalog = useCatalog(provider);
  const [from, setFrom] = useState(rule?.provider === provider ? rule.from : "");
  const [to, setTo] = useState(rule?.provider === provider ? rule.to : "");
  if (catalog.status === "loading") return note("Loading models…");
  if (catalog.status === "error") return note(modelsError("Couldn't load models", catalog.message));

  const options =
    catalog.status === "ready"
      ? catalog.models
          .filter((model) => model.isSelectable !== false && model.id !== "default")
          .map((model) => ({ value: model.id, label: model.label }))
      : [];
  if (!options.length) return note("This provider has no selectable models.");

  if (options.length === 1) return note("A backup requires two selectable models. Choose another provider.");

  const available = (id: string) => options.some((option) => option.value === id);
  const choices = (id: string, exclude = "") => [
    { value: "", label: "Choose a model" },
    ...(id && !available(id) ? [{ value: id, label: `${id} (unavailable)` }] : []),
    ...options.filter((option) => option.value !== exclude),
  ];
  const unchanged = rule?.provider === provider && from === rule.from && to === rule.to;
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
        label="Save model pair"
        actionLabel="Save"
        disabled={saving || unchanged || from === to || !available(from) || !available(to)}
        onPress={() => save({ provider, from, to })}
      />
    </SettingsCard>
  );
}
