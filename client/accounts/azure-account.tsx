import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { AccountView } from "../../shared/model";
import { addAzureAccount, updateAzureAccount } from "../../shared/rpc";
import type { ZeroSubStore } from "../store";
import { useText } from "../ui";
import { editedPrices, PriceFields, type PriceRow, toPriceRows } from "./api-price-form";
import { Field, FormFooter, useSave, useTextInput } from "./form";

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
  onSaving,
}: {
  theme: Theme;
  store: ZeroSubStore;
  /** Account being edited, absent on add. */
  account?: AccountView;
  /** Paid API accounts may take over automatically once all subscriptions are exhausted. */
  paidFallback: boolean;
  onDone(accountId: string, warning: string | null): void;
  onCancel(): void;
  onSaving?(saving: boolean): void;
}) {
  const text = useText(theme);
  const current = account?.azure ?? null;
  /** The settings as this form opened. Only what differs from them is sent, so a save elsewhere since then stays. */
  const [opened] = useState(current);
  const editing = Boolean(account);
  const [label, setLabel] = useState("");
  const [endpoint, setEndpoint] = useState(current?.endpoint ?? "");
  const [key, setKey] = useState("");
  const [rows, setRows] = useState<PriceRow[]>(() => toPriceRows(current?.prices ?? {}));
  const { saving, error, save } = useSave(store, onSaving);
  const input = useTextInput(theme, !saving);
  const endpointChanged = endpoint.trim() !== opened?.endpoint;
  const prices = editedPrices(rows, opened?.prices, current?.prices);

  async function submit() {
    if (!account)
      return store.rpc(addAzureAccount, { label: label.trim(), endpoint: endpoint.trim(), key: key.trim() });
    if (typeof prices === "string") throw new Error(prices);
    // A typed key goes only to the endpoint shown with it.
    const { warning } = await store.rpc(updateAzureAccount, {
      accountId: account.id,
      endpoint: endpointChanged || key.trim() ? endpoint.trim() : undefined,
      key: key.trim() || undefined,
      prices,
    });
    return { accountId: account.id, warning };
  }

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
        <PriceFields
          theme={theme}
          note="Per model (deployment name), for the cost estimate on the card. Without prices the card shows tokens only. Cached input without a price counts at the input price."
          rows={rows}
          setRows={setRows}
          used={used}
          saving={saving}
        />
      ) : null}
      <Text style={text.small}>
        {paidFallback
          ? "Billed per token by Azure. With paid API accounts turned on, Paseo Subscriptions moves ChatGPT agents onto it by itself only when every ChatGPT subscription account is out; you can always pick it for an agent or make it the default."
          : "Billed per token by Azure, so Paseo Subscriptions never moves agents onto it by itself: it's used only as the default or when you pick it for an agent."}{" "}
        The key is checked against the endpoint and stays on this host, readable only by you.
      </Text>
      <FormFooter
        theme={theme}
        editing={editing}
        missing={[
          !editing && !label.trim() && "name",
          !endpoint.trim() && "endpoint",
          !editing && !key.trim() && "key",
        ]}
        changed={Boolean(key.trim()) || endpointChanged || prices !== undefined}
        error={error}
        saving={saving}
        tooltip={editing ? "Save these settings" : "Check the key and add this account"}
        onCancel={onCancel}
        onSubmit={() => void save(submit, ({ accountId, warning }) => onDone(accountId, warning))}
      />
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
