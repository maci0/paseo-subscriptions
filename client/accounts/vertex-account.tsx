import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  type AccountView,
  type VertexFamily,
  VertexSchema,
  VertexPathSchema,
  VertexModelSchema,
  CloudProjectSchema,
} from "../../shared/model";
import { saveVertex } from "../../shared/rpc";
import { describe, type ZeroSubStore } from "../store";
import { ACTIONS, Button, ErrorText, useText } from "../ui";
import { Field, useInputStyle } from "./api-price-form";

export function VertexAccountForm({
  theme,
  store,
  family,
  account,
  onDone,
  onCancel,
}: {
  theme: PluginSurfaceProps["theme"];
  store: ZeroSubStore;
  family: VertexFamily;
  account?: AccountView;
  onDone(): void;
  onCancel(): void;
}) {
  const text = useText(theme);
  const input = useInputStyle(theme);
  const toast = useToast();
  const [label, setLabel] = useState(account?.label ?? "Vertex AI");
  const [path, setPath] = useState("");
  const [project, setProject] = useState(account?.vertex?.project ?? "");
  const [region, setRegion] = useState(account?.vertex?.region ?? "global");
  const [openCode, setOpenCode] = useState(account?.vertex?.openCode ?? false);
  const [shortcut, setShortcut] = useState(account?.vertex?.model ?? "");
  const model = family === "pi" || openCode ? shortcut.trim().replace(/^google-vertex\/(?=.)/, "") : "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  async function save() {
    if (busy || invalid) return;
    setBusy(true);
    setError(null);
    try {
      await store.rpc(saveVertex, {
        family,
        label: label.trim(),
        accountId: account?.id,
        credentialsPath: path.trim() || undefined,
        project: project.trim() || undefined,
        region: location,
        openCode,
        model: model || undefined,
      });
      toast.show(
        family === "pi" && !model
          ? "Vertex AI saved. Choose a google-vertex model in Pi."
          : "Vertex AI saved. New sessions use these settings.",
        { variant: "success" },
      );
      onDone();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  function field(title: string, value: string, change: (v: string) => void, placeholder: string, maxLength: number) {
    return (
      <Field theme={theme} title={title}>
        <TextInput
          accessibilityLabel={title}
          value={value}
          placeholder={placeholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          onChangeText={(v) => {
            setError(null);
            change(v);
          }}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          style={input}
          maxLength={maxLength}
        />
      </Field>
    );
  }
  return (
    <View style={{ gap: 12 }}>
      {field("Account name", label, setLabel, "Work", 40)}
      {field(
        "Service account file on host",
        path,
        setPath,
        account ? "Keep current file" : "~/.secrets/service-account.json",
        4096,
      )}
      <Text style={text.small}>
        Use a file path only.{" "}
        {account ? "Leave blank to keep the current file." : "Leave blank to use GOOGLE_APPLICATION_CREDENTIALS."}
      </Text>
      {field("Google Cloud project ID", project, setProject, "Use the file’s project", 30)}
      {field("Location", region, setRegion, "global", 40)}
      <SettingsSwitch
        label="Also use for OpenCode Vertex models"
        value={openCode}
        disabled={busy}
        onValueChange={setOpenCode}
      />
      {family === "pi" || openCode ? (
        <View style={{ gap: 4 }}>
          {field("Composer model shortcut (optional)", shortcut, setShortcut, "gemini-3.5-flash", 142)}
          <Text style={text.small}>
            {family === "pi" ? "Picking this Pi account selects the model. " : ""}
            {openCode ? "Adds a button to the OpenCode composer. " : ""}
            Use an ID your project can access.
          </Text>
        </View>
      ) : null}
      <Text style={text.small}>
        Billed by Google Cloud when selected. The host checks sign-in with gcloud without sending a prompt.
        {family === "pi" && !model ? " Choose a google-vertex Gemini model in Pi." : ""}
      </Text>
      <ErrorText theme={theme} error={invalid || error} />
      <View style={ACTIONS}>
        <Button theme={theme} label="Cancel" disabled={busy} onPress={onCancel} />
        <Button
          theme={theme}
          label={account ? "Verify and save" : "Verify and add"}
          tone="primary"
          busy={busy}
          disabled={!!invalid || !label.trim()}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}
