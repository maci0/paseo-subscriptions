import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { AccountView } from "../../shared/model";
import { addAzureAccount, updateAzureAccount } from "../../shared/rpc";
import { Field, fromPriceRows, priceRowsChanged, toPriceRows, useTextInput, type PriceRow } from "./api-price-form";
import { describe, type ZeroSubStore } from "../store";
import { Button, IconButton, useText } from "../ui";

type Theme = PluginSurfaceProps["theme"];

/**
 * Azure OpenAI accounts: ChatGPT (Codex) accounts that run Codex on an Azure OpenAI resource with an
 * API key. The key is typed here and never comes back from the host; the app sees only its last four
 * characters.
 */

const ENDPOINT_PLACEHOLDER = "https://<resource>.openai.azure.com/openai/v1";

/** The card's line about an Azure account: where it goes and which key it uses. */
export function azureCardDetails(account: AccountView): string | null {
  const azure = account.azure;
  if (!azure) return null;
  return `${azure.host} · Key${azure.keyHint ? ` …${azure.keyHint}` : ""}`;
}

/**
 * Add Azure OpenAI with a name, endpoint and key. Editing
 * retains the key unless replaced (reenter for new endpoints) and adds the price table
 * for the card's cost estimate.
 */
export function AzureAccountForm({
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
  const current = account?.azure ?? null;
  const editing = Boolean(account);
  const [label, setLabel] = useState("");
  const [endpoint, setEndpoint] = useState(current?.endpoint ?? "");
  const [key, setKey] = useState("");
  const [rows, setRows] = useState<PriceRow[]>(() => toPriceRows(current?.prices ?? {}));
  const nextRowId = useRef(rows.length);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = editing
    ? Boolean(key.trim()) ||
      endpoint.trim() !== (current?.endpoint ?? "") ||
      priceRowsChanged(rows, current?.prices ?? {})
    : Boolean(label.trim() && endpoint.trim() && key.trim());

  const submit = useCallback(async () => {
    if (!ready) return;
    setSaving(true);
    setError(null);
    try {
      if (account) {
        const prices = fromPriceRows(rows);
        if (typeof prices === "string") throw new Error(prices);
        const result = await store.rpc(updateAzureAccount, {
          accountId: account.id,
          endpoint: endpoint.trim(),
          key: key.trim() || undefined,
          prices,
        });
        await store.refresh();
        onDone(account.id, result.warning);
      } else {
        const result = await store.rpc(addAzureAccount, {
          label: label.trim(),
          endpoint: endpoint.trim(),
          key: key.trim(),
        });
        await store.refresh();
        onDone(result.accountId, result.warning);
      }
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setSaving(false);
    }
  }, [ready, account, rows, store, endpoint, key, label, onDone]);

  const input = useTextInput(theme);
  const cell = (row: PriceRow, field: Exclude<keyof PriceRow, "id">, placeholder: string, flex: number) =>
    input({
      value: row[field],
      onChangeText: (value) =>
        setRows((all) => all.map((current) => (current.id === row.id ? { ...current, [field]: value } : current))),
      placeholder,
      label: field === "model" ? "Model" : `${placeholder} price of ${row.model}`,
      maxLength: field === "model" ? 200 : 12,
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
            placeholder: "For example: Azure",
            label: "Account name",
            maxLength: 40,
            autoFocus: true,
          })}
        </Field>
      )}
      <Field theme={theme} title="Endpoint">
        {input({
          value: endpoint,
          onChangeText: setEndpoint,
          placeholder: ENDPOINT_PLACEHOLDER,
          label: "Endpoint URL",
          maxLength: 2048,
        })}
        <Text style={text.small}>
          Your resource's v1 API, https:// only. A bare resource URL gets /openai/v1 added.
        </Text>
      </Field>
      <Field theme={theme} title="API key">
        {input({
          value: key,
          onChangeText: setKey,
          placeholder: current
            ? `Leave empty to keep the current one${current.keyHint ? ` (…${current.keyHint})` : ""}; needed again for a new endpoint`
            : "Key 1 or Key 2 of the resource",
          label: "API key",
          maxLength: 4096,
          secure: true,
        })}
      </Field>
      {editing ? (
        <Field theme={theme} title="Prices (optional, USD per 1M tokens)">
          <Text style={text.small}>
            Per model (deployment name), for the cost estimate on the card. Without prices the card shows tokens only.
            Cached input without a price counts at the input price.
          </Text>
          {rows.map((row) => (
            <View key={row.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {cell(row, "model", "Model", 2)}
              {cell(row, "input", "Input", 1)}
              {cell(row, "cachedInput", "Cached", 1)}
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
                    output: "",
                  },
                ]);
              }}
            />
          </View>
        </Field>
      ) : null}
      <Text style={text.small}>
        {paidFallback
          ? "Billed per token by Azure. With paid API accounts turned on, Paseo Subscriptions moves ChatGPT agents onto it by itself only when every ChatGPT subscription account is out; you can always pick it for an agent or make it the default."
          : "Billed per token by Azure, so Paseo Subscriptions never moves agents onto it by itself: it's used only as the default or when you pick it for an agent."}{" "}
        The key is checked against the endpoint and stays on this host, readable only by you.
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={text.danger}>
          {error}
        </Text>
      ) : null}
      {!ready && !error ? (
        <Text style={text.small}>
          {editing
            ? "Change key, endpoint, price."
            : !label.trim()
              ? "Add a name, endpoint and key to add this account."
              : !endpoint.trim()
                ? "Add the endpoint to add this account."
                : "Add the key to add this account."}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
        <Button
          theme={theme}
          label="Cancel"
          tooltip={editing ? "Keep the current settings" : "Close without adding an account"}
          tooltipAlign="end"
          onPress={onCancel}
        />
        <Button
          theme={theme}
          tone="primary"
          label={editing ? "Save" : "Add account"}
          tooltip={editing ? "Save these settings" : "Check the key and add this account"}
          tooltipAlign="end"
          busy={saving}
          disabled={!ready}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}

/** Edits an Azure OpenAI account from its card: endpoint, key and prices. */
export function AzureAccountModal({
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
    <Modal title={`Azure settings for ${account.label}`} open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <AzureAccountForm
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
