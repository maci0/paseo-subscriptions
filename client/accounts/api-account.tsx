import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  type AccountView,
  type ApiKeyKind,
  type Family,
  onAnthropicApi,
  type TrafficSwitches,
} from "../../shared/model";
import { addApiAccount, updateApiAccount } from "../../shared/rpc";
import { useStore, type ZeroSubStore } from "../store";
import { INSECURE_HTTP_HINT, insecureHttpUrl, useText } from "../ui";
import { Field, FormFooter, kept, useSave, useTextInput } from "./form";
import { SessionsSwitch } from "./sessions-switch";

type Theme = PluginSurfaceProps["theme"];

const KEY_KINDS: readonly { label: string; value: ApiKeyKind }[] = [
  { label: "API key (x-api-key)", value: "api_key" },
  { label: "Auth token (Authorization: Bearer)", value: "auth_token" },
];

const TRAFFIC: readonly { field: keyof TrafficSwitches; label: string; hint: string }[] = [
  {
    field: "disableTelemetry",
    label: "Turn off telemetry",
    hint: "DISABLE_TELEMETRY: no usage analytics or feature-flag fetches.",
  },
  {
    field: "disableErrorReporting",
    label: "Turn off error reporting",
    hint: "DISABLE_ERROR_REPORTING: no crash reports.",
  },
  {
    field: "disableNonessentialTraffic",
    label: "Turn off all nonessential traffic",
    hint: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: only model requests go out. Also stops telemetry, error reports, auto-updates, plugin downloads and similar extras.",
  },
];

/**
 * An API key account. Adding asks for a name and optional proxy; editing keeps the key unless
 * replaced, and the proxy has its own button on the card. Every family takes a key; a base URL is
 * required for an Antigravity gateway, optional for Claude and Pi, and not offered for ChatGPT. Only
 * Claude has key types, the sessions folder and traffic switches.
 */
export function ApiAccountForm({
  theme,
  store,
  account,
  family = account?.family ?? "claude",
  onDone,
  onCancel,
  onSaving,
}: {
  theme: Theme;
  store: ZeroSubStore;
  /** Account being edited, absent on add. */
  account?: AccountView;
  family?: Family;
  onDone(accountId: string): void;
  onCancel(): void;
  onSaving?(saving: boolean): void;
}) {
  const text = useText(theme);
  const claude = family === "claude";
  const pi = family === "pi";
  const gateway = family === "antigravity";
  const paidFallback = useStore(store).state?.paidApiFallback ?? false;
  const editing = Boolean(account);
  const current = account?.api ?? null;
  const [opened] = useState(current);
  const [label, setLabel] = useState("");
  const [keyKind, setKeyKind] = useState<ApiKeyKind>(current?.keyKind ?? "api_key");
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? "");
  const [proxy, setProxy] = useState("");
  const [shareSessions, setShareSessions] = useState(false);
  const [switches, setSwitches] = useState<TrafficSwitches>({
    disableTelemetry: current?.disableTelemetry ?? false,
    disableErrorReporting: current?.disableErrorReporting ?? false,
    disableNonessentialTraffic: current?.disableNonessentialTraffic ?? false,
  });
  const { saving, error, save } = useSave(store, onSaving);
  const input = useTextInput(theme, !saving);

  async function submit() {
    const fields = { baseUrl: baseUrl.trim(), ...(claude ? { keyKind, ...switches } : {}) };
    if (account) {
      const saved = { ...fields, key: key.trim() || undefined };
      // A typed key goes only to the address shown with it, as the type shown.
      if (!saved.key) {
        saved.baseUrl = kept(saved.baseUrl, opened?.baseUrl ?? "", current?.baseUrl ?? "");
        if (claude) saved.keyKind = kept(keyKind, opened?.keyKind ?? "api_key", current?.keyKind);
      }
      if (claude)
        for (const { field } of TRAFFIC)
          saved[field] = kept(switches[field], Boolean(opened?.[field]), Boolean(current?.[field]));
      await store.rpc(updateApiAccount, { accountId: account.id, ...saved });
      return account.id;
    }
    const added = await store.rpc(addApiAccount, {
      ...fields,
      family: family as "claude" | "codex" | "pi" | "antigravity",
      label: label.trim(),
      key: key.trim(),
      proxy: proxy.trim() || undefined,
      shareSessions: shareSessions || undefined,
    });
    return added.accountId;
  }

  const keyName = keyKind === "api_key" ? "API key" : "Auth token";
  const insecure = insecureHttpUrl(baseUrl);
  const insecureHint = gateway ? "Use https:// for a gateway outside this machine." : INSECURE_HTTP_HINT;

  return (
    <View style={{ gap: 12 }}>
      {editing ? null : (
        <Field theme={theme} title="Name">
          {input({
            value: label,
            onChangeText: setLabel,
            placeholder: "For example: API or Gateway",
            label: "Account name",
            maxLength: 40,
            autoFocus: true,
          })}
        </Field>
      )}
      {claude ? (
        <SettingsCard>
          <SettingsSelect<ApiKeyKind>
            label="Key type"
            value={keyKind}
            options={KEY_KINDS}
            disabled={saving}
            onValueChange={(value) => setKeyKind(value)}
          />
        </SettingsCard>
      ) : null}
      <Field theme={theme} title={pi ? "Anthropic API key" : keyName}>
        {input({
          value: key,
          onChangeText: setKey,
          placeholder: current
            ? `Leave empty to keep the current one${current.keyHint ? ` (…${current.keyHint})` : ""}${family === "codex" ? "" : "; needed again for a new base URL"}`
            : claude || pi
              ? "sk-ant-…"
              : "sk-…",
          label: keyName,
          maxLength: 4096,
          secure: true,
        })}
      </Field>
      {family === "codex" ? null : (
        <>
          <Field theme={theme} title={gateway ? "Base URL" : "Base URL (optional)"}>
            {input({
              value: baseUrl,
              onChangeText: setBaseUrl,
              placeholder: `${gateway ? "" : "Empty: Anthropic's API · for example "}https://gateway.example.com`,
              label: "Base URL",
              maxLength: 2048,
              hint: insecure ? insecureHint : undefined,
              invalid: insecure,
            })}
            {insecure ? (
              <Text style={text.small} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                {insecureHint}
              </Text>
            ) : null}
          </Field>
          {editing ? null : (
            <Field theme={theme} title="Proxy (optional)">
              {input({
                value: proxy,
                onChangeText: setProxy,
                placeholder: "http://127.0.0.1:7890",
                label: "Proxy URL",
                maxLength: 2048,
              })}
              {pi ? (
                <Text style={text.small}>
                  Every request its Pi agents make goes through it, Anthropic's and other providers' alike.
                </Text>
              ) : null}
            </Field>
          )}
        </>
      )}
      {claude ? (
        <>
          {editing ? null : <SessionsSwitch value={shareSessions} disabled={saving} onValueChange={setShareSessions} />}
          <View style={{ gap: 6 }}>
            <Text style={text.strong}>Traffic to Anthropic</Text>
            <Text style={text.small}>
              Each is off unless you turn it on. With a base URL, model requests go there either way; these decide what
              else Claude Code sends to Anthropic directly.
            </Text>
            <SettingsCard>
              {TRAFFIC.map(({ field, label, hint }) => (
                <SettingsSwitch
                  key={field}
                  label={label}
                  hint={hint}
                  value={switches[field]}
                  disabled={saving}
                  onValueChange={(value) => setSwitches((previous) => ({ ...previous, [field]: value }))}
                />
              ))}
            </SettingsCard>
          </View>
        </>
      ) : null}
      <Text style={text.small}>
        {pi && account?.kind === "main"
          ? "This changes Pi's own ~/.pi/agent/auth.json and models.json, which pi in a terminal uses too (a copy of each as it was is kept in Paseo Subscriptions's backups). An Anthropic sign-in made with /login there is replaced by the key. Pi agents started afterwards use it; running ones keep theirs until they reopen."
          : `${
              paidFallback && (family === "codex" || (claude && onAnthropicApi(baseUrl)))
                ? claude
                  ? "Billed per use. With paid API accounts turned on, Paseo Subscriptions moves Claude agents onto it by itself only when every Claude subscription account is out, and back once one has room; you can always pick it for an agent, or make it the default."
                  : "Billed per use. With paid API accounts turned on, Paseo Subscriptions moves ChatGPT agents onto it by itself only when every ChatGPT subscription account is out; new agents go back to one once it has room. You can always pick it for an agent, or make it the default."
                : `Billed per use, so Paseo Subscriptions never moves agents onto it by itself${
                    claude && paidFallback
                      ? " (with paid API accounts turned on, only a key on Anthropic's own API stands in)"
                      : ""
                  }: it's used only as the default or when you pick it for an agent.`
            } The key stays on this host.`}
      </Text>
      <FormFooter
        theme={theme}
        editing={editing}
        missing={[
          !editing && !label.trim() && "name",
          !editing && !key.trim() && "key",
          gateway && !baseUrl.trim() && "base URL",
        ]}
        changed={
          Boolean(key.trim()) ||
          keyKind !== (opened?.keyKind ?? "api_key") ||
          baseUrl.trim() !== (opened?.baseUrl ?? "") ||
          TRAFFIC.some(({ field }) => switches[field] !== Boolean(opened?.[field]))
        }
        error={error}
        saving={saving}
        tooltip={editing ? "Save these settings" : "Add this API account"}
        onCancel={onCancel}
        onSubmit={() => void save(submit, onDone)}
      />
    </View>
  );
}

/** Edits an API account from its card (Pi's own login's key too). */
export function ApiAccountModal({
  theme,
  store,
  account,
  onClose,
}: {
  theme: Theme;
  store: ZeroSubStore;
  account: AccountView;
  onClose(): void;
}) {
  const toast = useToast();
  return (
    <Modal title={`API settings for ${account.label}`} open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <ApiAccountForm
          theme={theme}
          store={store}
          account={account}
          onCancel={onClose}
          onDone={() => {
            toast.show(`${account.label} updated. Agents and terminal sessions started from now on use it.`, {
              variant: "success",
            });
            onClose();
          }}
        />
      </Modal.Content>
    </Modal>
  );
}
