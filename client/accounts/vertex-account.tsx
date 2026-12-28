import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  type AccountView,
  CloudProjectSchema,
  type VertexFamily,
  VertexModelSchema,
  VertexPathSchema,
  VertexSchema,
} from "../../shared/model";
import { saveVertex } from "../../shared/rpc";
import type { ZeroSubStore } from "../store";
import { useText } from "../ui";
import { Field, FormFooter, kept, useSave, useTextInput } from "./form";

export function VertexAccountForm({
  theme,
  store,
  family,
  account,
  onDone,
  onCancel,
  onSaving,
}: {
  theme: PluginSurfaceProps["theme"];
  store: ZeroSubStore;
  family: VertexFamily;
  account?: AccountView;
  onDone(): void;
  onCancel(): void;
  onSaving?(saving: boolean): void;
}) {
  const text = useText(theme);
  const { saving, error, setError, save } = useSave(store, onSaving);
  const input = useTextInput(theme, !saving);
  const toast = useToast();
  const current = {
    label: account?.label ?? "Vertex AI",
    project: "",
    region: "global",
    openCode: false,
    model: "",
    ...account?.vertex,
  };
  const [opened] = useState(current);
  const [label, setLabel] = useState(opened.label);
  const [path, setPath] = useState("");
  const [project, setProject] = useState(opened.project);
  const [region, setRegion] = useState(opened.region);
  const [openCode, setOpenCode] = useState(opened.openCode);
  const [shortcut, setShortcut] = useState(opened.model);
  const model = family === "pi" || openCode ? shortcut.trim().replace(/^google-vertex\/(?=.)/, "") : "";
  const location = region.trim();
  const invalid =
    path.trim() && !VertexPathSchema.safeParse(path).success
      ? "Enter a path to a JSON file, never the key itself."
      : project.trim() && !CloudProjectSchema.safeParse(project).success
        ? "Enter a project ID or project number."
        : family === "antigravity" && !["global", "us", "eu"].includes(location)
          ? "Choose global, us or eu for Antigravity."
          : model && (!VertexModelSchema.safeParse(model).success || (family === "pi" && !model.startsWith("gemini-")))
            ? "Enter a model ID such as gemini-3.5-flash."
            : !VertexSchema.shape.region.safeParse(location).success
              ? "Enter a location such as global or us-central1."
              : null;
  const edited =
    [label.trim(), path.trim(), project.trim(), location, openCode, model].join() !==
    [opened.label, "", opened.project, opened.region, opened.openCode, opened.model].join();
  // A typed shortcut goes with the switch shown beside it: the server refuses one without it.
  const on = family !== "pi" && model !== opened.model ? openCode : kept(openCode, opened.openCode, current.openCode);
  const submit = () =>
    store.rpc(saveVertex, {
      family,
      label: kept(label.trim(), opened.label, current.label),
      accountId: account?.id,
      credentialsPath: path.trim() || undefined,
      project: kept(project.trim(), opened.project, current.project) || undefined,
      region: kept(location, opened.region, current.region),
      openCode: on,
      model: ((family === "pi" || on) && kept(model, opened.model, current.model)) || undefined,
    });
  function done() {
    toast.show(
      account && !edited
        ? "Vertex AI sign-in works."
        : family === "pi" && !model
          ? "Vertex AI saved. Choose a google-vertex model in Pi."
          : "Vertex AI saved. New sessions use these settings.",
      { variant: "success" },
    );
    onDone();
  }
  function field(
    title: string,
    value: string,
    change: (v: string) => void,
    placeholder: string,
    maxLength: number,
    hint?: string,
  ) {
    return (
      <Field theme={theme} title={title}>
        {input({
          value,
          onChangeText: (typed) => {
            setError(null);
            change(typed);
          },
          placeholder,
          label: title,
          maxLength,
        })}
        {hint ? <Text style={text.small}>{hint}</Text> : null}
      </Field>
    );
  }
  return (
    <View style={{ gap: 16 }}>
      {field("Name", label, setLabel, "Work", 40)}
      {field(
        "Service account file on host",
        path,
        setPath,
        account ? "Keep current file" : "~/.secrets/service-account.json",
        4096,
        account ? "Use a file path only." : "Use a file path only. Leave blank to use GOOGLE_APPLICATION_CREDENTIALS.",
      )}
      {field("Google Cloud project ID", project, setProject, "Use the file's project", 30)}
      {field("Location", region, setRegion, "global", 40)}
      <SettingsCard>
        <SettingsSwitch
          label="Also use for OpenCode Vertex models"
          value={openCode}
          disabled={saving}
          onValueChange={setOpenCode}
        />
      </SettingsCard>
      {family === "pi" || openCode
        ? field(
            "Composer model shortcut (optional)",
            shortcut,
            setShortcut,
            "gemini-3.5-flash",
            142,
            `${family === "pi" ? "Picking this Pi account selects the model. " : ""}${openCode ? "Adds a button to the OpenCode composer. " : ""}Use an ID your project can access.`,
          )
        : null}
      <Text style={text.small}>
        Billed by Google Cloud when selected. The host checks sign-in with gcloud without sending a prompt.
        {family === "pi" && !model ? " Choose a google-vertex Gemini model in Pi." : ""}
      </Text>
      <FormFooter
        theme={theme}
        editing={Boolean(account)}
        changed={edited}
        // The server refuses a service account file that changed until it's checked again.
        recheck
        missing={[!label.trim() && "name"]}
        invalid={invalid}
        error={error}
        saving={saving}
        tooltip={account ? "Check sign-in and save these settings" : "Check sign-in and add this account"}
        onCancel={onCancel}
        onSubmit={() => void save(submit, done)}
      />
    </View>
  );
}
