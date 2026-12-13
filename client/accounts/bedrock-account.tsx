import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { AccountView, BedrockModels, BedrockSource } from "../../shared/model";
import { addBedrockAccount, detectBedrockRegion, updateBedrockAccount } from "../../shared/rpc";
import {
  Field,
  fromPriceRows,
  priceRowsChanged,
  toBedrockPriceRows,
  useTextInput,
  type BedrockPriceRow,
} from "./api-price-form";
import { SessionsSwitch } from "./sessions-switch";
import { describe, type ZeroSubStore } from "../store";
import { ACTIONS, Button, IconButton, RADIUS, targetSize, useText, ErrorText, CANCEL_TIP, KEEP_TIP } from "../ui";

type Theme = PluginSurfaceProps["theme"];

/** Bedrock accounts: Claude Code on AWS credentials (host, profile, or stored key). Secrets never return. */

const SOURCES: ReadonlyArray<{ value: BedrockSource; label: string }> = [
  { value: "host", label: "Host's AWS credentials" },
  { value: "profile", label: "AWS profile" },
  { value: "keys", label: "Access key" },
];

const MODEL_FIELDS: ReadonlyArray<{ field: keyof BedrockModels; title: string; placeholder: string }> = [
  {
    field: "model",
    title: "Default model (ANTHROPIC_MODEL)",
    placeholder: "For example: global.anthropic.claude-sonnet-4-5-20250929-v1:0",
  },
  { field: "opus", title: "Opus (ANTHROPIC_DEFAULT_OPUS_MODEL)", placeholder: "Opus model or inference-profile ID" },
  {
    field: "sonnet",
    title: "Sonnet (ANTHROPIC_DEFAULT_SONNET_MODEL)",
    placeholder: "Sonnet model or inference-profile ID",
  },
  {
    field: "haiku",
    title: "Haiku (ANTHROPIC_DEFAULT_HAIKU_MODEL)",
    placeholder: "Haiku model or inference-profile ID",
  },
];

const REGION_FROM: Record<"environment" | "config" | "instance", string> = {
  environment: "From the daemon's AWS_REGION.",
  config: "From the host's ~/.aws/config.",
  instance: "From the EC2 instance the host runs on.",
};

/** The card's line about a Bedrock account: its region and where its credentials come from. */
export function bedrockCardDetails(account: AccountView): string | null {
  const bedrock = account.bedrock;
  if (!bedrock) return null;
  const source =
    bedrock.source === "profile"
      ? `profile ${bedrock.profile ?? ""}`.trim()
      : bedrock.source === "keys"
        ? `access key${bedrock.keyHint ? ` …${bedrock.keyHint}` : ""}`
        : "host's AWS credentials";
  return `${bedrock.region} · ${source}`;
}

/**
 * Add Bedrock with a name, region (prefilled from host AWS settings on open, if available),
 * credential source and optional model overrides. Edits keep stored secrets unless replaced and
 * add prices for card estimates.
 */
export function BedrockAccountForm({
  theme,
  store,
  account,
  paidFallback,
  onDone,
  onCancel,
}: {
  theme: Theme;
  store: ZeroSubStore;
  /** Account being edited, absent on add. */
  account?: AccountView;
  /** Paid API accounts may take over automatically once all subscriptions are exhausted. */
  paidFallback: boolean;
  onDone(accountId: string, warning: string | null): void;
  onCancel(): void;
}) {
  const text = useText(theme);
  const current = account?.bedrock ?? null;
  const editing = Boolean(account);
  const [label, setLabel] = useState("");
  const [shareSessions, setShareSessions] = useState(false);
  const [region, setRegion] = useState(current?.region ?? "");
  const [regionNote, setRegionNote] = useState<string | null>(null);
  const [source, setSource] = useState<BedrockSource>(current?.source ?? "host");
  const [profile, setProfile] = useState(current?.profile ?? "");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [models, setModels] = useState<BedrockModels>(
    current?.models ?? { model: "", opus: "", sonnet: "", haiku: "" },
  );
  const [rows, setRows] = useState<BedrockPriceRow[]>(() => toBedrockPriceRows(current?.prices ?? {}));
  const nextRowId = useRef(rows.length);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The region was typed in, so a lookup answering late leaves it alone. */
  const regionTyped = useRef(editing);
  const sourceRefs = useRef<(View | null)[]>([]);

  // The host's region is only looked up here, as the form opens: it can take a moment (an EC2 host's
  // comes from its metadata service), and the field stays editable meanwhile.
  useEffect(() => {
    if (editing) return;
    let live = true;
    setRegionNote("Looking up the host's AWS region…");
    store
      .rpc(detectBedrockRegion, {})
      .then((found) => {
        if (!live) return;
        if (found.region && found.source && !regionTyped.current) {
          setRegion(found.region);
          setRegionNote(REGION_FROM[found.source]);
        } else setRegionNote(null);
      })
      .catch(() => live && setRegionNote(null));
    return () => {
      live = false;
    };
  }, [editing, store]);

  // Editing an access key: the stored ID is only shown by its hint, so a new ID needs its secret too.
  const keepsKey = editing && current?.source === "keys" && source === "keys" && !accessKeyId.trim();
  const credentialsReady =
    source === "host" ||
    (source === "profile" ? Boolean(profile.trim()) : keepsKey || Boolean(accessKeyId.trim() && secret.trim()));
  const ready = editing
    ? Boolean(
        region.trim() &&
          credentialsReady &&
          (region.trim() !== (current?.region ?? "") ||
            source !== (current?.source ?? "host") ||
            (source === "profile" && profile.trim() !== (current?.profile ?? "")) ||
            (source === "keys" && (accessKeyId.trim() || secret.trim() || sessionToken.trim())) ||
            MODEL_FIELDS.some(({ field }) => models[field].trim() !== (current?.models[field] ?? "")) ||
            priceRowsChanged(rows, current?.prices ?? {}, true)),
      )
    : Boolean(region.trim()) && credentialsReady && Boolean(label.trim());

  const submit = useCallback(async () => {
    if (!ready) return;
    setSaving(true);
    setError(null);
    try {
      const keys = source === "keys";
      const fields = {
        region: region.trim(),
        source,
        profile: source === "profile" ? profile.trim() : undefined,
        accessKeyId: keys && accessKeyId.trim() ? accessKeyId.trim() : undefined,
        secretAccessKey: keys && secret.trim() ? secret.trim() : undefined,
        sessionToken: keys && sessionToken.trim() ? sessionToken.trim() : undefined,
        models,
      };
      if (account) {
        const prices = fromPriceRows(rows, true);
        if (typeof prices === "string") throw new Error(prices);
        const result = await store.rpc(updateBedrockAccount, { accountId: account.id, ...fields, prices });
        await store.refresh();
        onDone(account.id, result.warning);
      } else {
        const result = await store.rpc(addBedrockAccount, {
          label: label.trim(),
          ...fields,
          shareSessions: shareSessions || undefined,
        });
        await store.refresh();
        onDone(result.accountId, result.warning);
      }
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setSaving(false);
    }
  }, [
    ready,
    region,
    source,
    profile,
    accessKeyId,
    secret,
    sessionToken,
    models,
    account,
    rows,
    store,
    label,
    shareSessions,
    onDone,
  ]);

  const input = useTextInput(theme);
  const cell = (row: BedrockPriceRow, field: Exclude<keyof BedrockPriceRow, "id">, placeholder: string, flex: number) =>
    input({
      value: row[field],
      onChangeText: (value) =>
        setRows((all) => all.map((current) => (current.id === row.id ? { ...current, [field]: value } : current))),
      placeholder,
      label: field === "model" ? "Model" : `${placeholder} price of ${row.model}`,
      maxLength: field === "model" ? 200 : 12,
      numeric: field !== "model",
      flex,
    });
  const used = Object.keys(current?.usage?.models ?? {});

  return (
    <View style={{ gap: 12 }}>
      {editing ? null : (
        <Field theme={theme} title="Name">
          {input({
            value: label,
            onChangeText: setLabel,
            placeholder: "For example: Bedrock",
            label: "Account name",
            maxLength: 40,
            autoFocus: true,
          })}
        </Field>
      )}
      <Field theme={theme} title="AWS region">
        {input({
          value: region,
          onChangeText: (value) => {
            regionTyped.current = true;
            setRegion(value);
          },
          placeholder: "For example: us-east-1",
          label: "AWS region",
          maxLength: 40,
        })}
        {regionNote ? <Text style={text.small}>{regionNote}</Text> : null}
      </Field>
      <Field theme={theme} title="Credentials">
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="Credentials"
          style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}
        >
          {SOURCES.map((option, radioIndex) => (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityState={{ checked: source === option.value }}
              aria-checked={source === option.value}
              tabIndex={source === option.value ? 0 : -1}
              accessibilityLabel={option.label}
              {...(Platform.OS === "web"
                ? {
                    ref: (node: View | null) => {
                      sourceRefs.current[radioIndex] = node;
                    },
                    onKeyDown: (event: { key: string; preventDefault(): void }) => {
                      const index = SOURCES.findIndex((entry) => entry.value === option.value);
                      const move =
                        event.key === "ArrowRight" || event.key === "ArrowDown"
                          ? (index + 1) % SOURCES.length
                          : event.key === "ArrowLeft" || event.key === "ArrowUp"
                            ? (index - 1 + SOURCES.length) % SOURCES.length
                            : event.key === "Home"
                              ? 0
                              : event.key === "End"
                                ? SOURCES.length - 1
                                : -1;
                      if (move < 0) {
                        if (event.key === " " || event.key === "Enter") {
                          event.preventDefault();
                          setSource(option.value);
                        }
                        return;
                      }
                      event.preventDefault();
                      setSource(SOURCES[move]?.value ?? option.value);
                      sourceRefs.current[move]?.focus();
                    },
                  }
                : {})}
              onPress={() => setSource(option.value)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                minHeight: targetSize(32),
                borderRadius: RADIUS.control,
                borderWidth: 1,
                borderColor: source === option.value ? theme.colors.accent : theme.colors.border,
                backgroundColor: source === option.value ? theme.colors.surface2 : "transparent",
              }}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 13,
                  lineHeight: 18,
                  fontWeight: source === option.value ? "600" : "400",
                }}
              >
                {option.label}
              </Text>
            </Pressable>
          ))}
        </View>
        {source === "host" ? (
          <Text style={text.small}>
            The AWS default chain on the host: the daemon's environment, ~/.aws, or an EC2 instance or ECS task role.
            Nothing is stored.
          </Text>
        ) : source === "profile" ? (
          <>
            {input({
              value: profile,
              onChangeText: setProfile,
              placeholder: "Profile name in the host's ~/.aws config",
              label: "AWS profile",
              maxLength: 128,
            })}
            <Text style={text.small}>Only the profile's name is stored; its credentials stay in ~/.aws.</Text>
          </>
        ) : (
          <>
            {input({
              value: accessKeyId,
              onChangeText: setAccessKeyId,
              placeholder: current?.keyHint
                ? `Leave empty to keep …${current.keyHint}`
                : "Access key ID (AKIA… or ASIA…)",
              label: "Access key ID",
              maxLength: 128,
            })}
            {input({
              value: secret,
              onChangeText: setSecret,
              placeholder: keepsKey ? "Leave empty to keep the current secret" : "Secret access key",
              label: "Secret access key",
              maxLength: 1024,
              secure: true,
            })}
            {input({
              value: sessionToken,
              onChangeText: setSessionToken,
              placeholder:
                keepsKey && current?.sessionToken
                  ? "Leave empty to keep the current session token"
                  : "Session token (optional, for temporary credentials)",
              label: "Session token",
              maxLength: 4096,
              secure: true,
            })}
            <Text style={text.small}>Kept only in the account's folder on this host, readable only by you.</Text>
          </>
        )}
      </Field>
      <Field theme={theme} title="Models (optional)">
        <Text style={text.small}>
          Bedrock model or inference-profile IDs, as enabled in your AWS account. Empty uses Claude Code's own Bedrock
          defaults.
        </Text>
        {MODEL_FIELDS.map(({ field, title, placeholder }) => (
          <View key={field} style={{ gap: 4 }}>
            <Text style={text.small}>{title}</Text>
            {input({
              value: models[field],
              onChangeText: (value) => setModels((all) => ({ ...all, [field]: value })),
              placeholder,
              label: title,
              maxLength: 200,
            })}
          </View>
        ))}
      </Field>
      {editing ? (
        <Field theme={theme} title="Prices (optional, USD per 1M tokens)">
          <Text style={text.small}>
            Per model, as Claude Code names it in its session files, for the cost estimate on the card. Without prices
            the card shows tokens only. Cache reads or writes without a price count at the input price.
          </Text>
          {rows.map((row) => (
            <View key={row.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {cell(row, "model", "Model", 2)}
              {cell(row, "input", "Input", 1)}
              {cell(row, "cachedInput", "Cache read", 1)}
              {cell(row, "cacheWrite", "Cache write", 1)}
              {cell(row, "output", "Output", 1)}
              <IconButton
                theme={theme}
                icon="Trash2"
                label={row.model ? `Remove prices for ${row.model}` : "Remove price"}
                tooltip="Remove this model's prices"
                onPress={() => setRows((all) => all.filter((current) => current.id !== row.id))}
              />
            </View>
          ))}
          <View style={{ flexDirection: "row" }}>
            <Button
              theme={theme}
              size="small"
              icon="Plus"
              label="Add model"
              tooltip="Add prices for another model"
              tooltipAlign="start"
              onPress={() => {
                const id = nextRowId.current++;
                setRows((all) => [
                  ...all,
                  {
                    id,
                    model: used.find((model) => !all.some((row) => row.model === model)) ?? "",
                    input: "",
                    cachedInput: "",
                    cacheWrite: "",
                    output: "",
                  },
                ]);
              }}
            />
          </View>
        </Field>
      ) : null}
      {editing ? null : <SessionsSwitch value={shareSessions} onValueChange={setShareSessions} />}
      <Text style={text.small}>
        {paidFallback
          ? "Billed per token by AWS. With paid API accounts turned on, Paseo Subscriptions moves Claude agents onto it by itself only when every Claude subscription account is out, and back once one has room; you can always pick it for an agent or make it the default."
          : "Billed per token by AWS, so Paseo Subscriptions never moves agents onto it by itself: it's used only as the default or when you pick it for an agent."}{" "}
        The credentials are checked with the host's aws command when it has one.
      </Text>
      <ErrorText theme={theme} error={error} />
      {!ready && !error ? (
        <Text style={text.small}>
          {editing
            ? "Change something."
            : !region.trim()
              ? "Add the AWS region to add this account."
              : !editing && !label.trim()
                ? "Add a name to add this account."
                : source === "profile"
                  ? "Add the AWS profile name to add this account."
                  : "Add the access key ID and secret to add this account."}
        </Text>
      ) : null}
      <View style={ACTIONS}>
        <Button
          theme={theme}
          label="Cancel"
          tooltip={editing ? KEEP_TIP : CANCEL_TIP}
          tooltipAlign="end"
          onPress={onCancel}
        />
        <Button
          theme={theme}
          tone="primary"
          label={editing ? "Save" : "Add account"}
          tooltip={editing ? "Save these settings" : "Check the credentials and add this account"}
          tooltipAlign="end"
          busy={saving}
          disabled={!ready}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}

/** Edits an AWS Bedrock account from its card: region, credentials, models and prices. */
export function BedrockAccountModal({
  theme,
  store,
  account,
  paidFallback,
  onClose,
}: {
  theme: Theme;
  store: ZeroSubStore;
  account: AccountView;
  paidFallback: boolean;
  onClose(): void;
}) {
  const toast = useToast();
  return (
    <Modal title={`Bedrock settings for ${account.label}`} open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <BedrockAccountForm
          theme={theme}
          store={store}
          account={account}
          paidFallback={paidFallback}
          onCancel={onClose}
          onDone={(_, warning) => {
            if (warning) toast.show(warning, { variant: "warning", durationMs: 8_000 });
            else toast.show(`${account.label} updated. Agents started from now on use it.`, { variant: "success" });
            onClose();
          }}
        />
      </Modal.Content>
    </Modal>
  );
}
