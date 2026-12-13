import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState, type ComponentType } from "react";
import { Text, View } from "react-native";
import { canStandIn, paidStandIn } from "../../shared/format";
import { FAMILY_LABEL, type Family } from "../../shared/model";
import { forkAgent } from "../../shared/rpc";
import { describe, useStore, type ZeroSubStore } from "../store";
import { Button, useText } from "../ui";

/**
 * Confirmation for continuing a stopped agent's work with the other provider. The new agent starts
 * working at once, hence the confirmation; refusals (say, no mode as careful as this agent's) show
 * here. Reads accounts from the store on render to stay current while open.
 */
export function forkPopover(
  store: ZeroSubStore,
  agentId: string,
  from: Family,
  to: Family,
): ComponentType<PluginButtonContentProps> {
  // biome-ignore lint/correctness/noComponentHookFactories: The menu retains the selected component until the confirmation closes.
  return function ForkPopover({ theme, close }: PluginButtonContentProps) {
    const toast = useToast();
    const text = useText(theme);
    const { state } = useStore(store);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const accounts = state?.accounts ?? [];
    // Where the server would put the new agent: on an API account only with paid API fallback on.
    const paidFallback = state?.paidApiFallback ?? false;
    const target = accounts.some((account) => account.family === to && canStandIn(account, paidFallback));
    const readyApi = (account: (typeof accounts)[number]) =>
      account.family === to && account.auth === "api" && account.status === "ready";
    const api = !target && accounts.some(readyApi);
    const setting = api && !paidFallback && accounts.some((account) => readyApi(account) && paidStandIn(account));
    const roomBack = accounts.some((account) => account.family === from && canStandIn(account, paidFallback));

    const start = async () => {
      setBusy(true);
      setError(null);
      try {
        const fork = await store.rpc(forkAgent, { agentId });
        close();
        toast.show(`Continuing on ${FAMILY_LABEL[to]} in “${fork.title}”`, { variant: "success", durationMs: 5_000 });
      } catch (failure) {
        setError(describe(failure));
        setBusy(false);
      }
    };

    return (
      <View style={{ gap: 12, maxWidth: 360 }}>
        <Text style={text.heading}>Continue on {FAMILY_LABEL[to]}?</Text>
        <Text style={text.body}>
          {roomBack
            ? `A ${FAMILY_LABEL[from]} account has room again; you can also move this agent to it from this menu instead.`
            : `No ${FAMILY_LABEL[from]} account is available to take over right now.`}{" "}
          This starts a new {FAMILY_LABEL[to]} agent in this workspace with the conversation so far, allowed no more
          than this agent is. This agent stays as it is.
        </Text>
        {target ? null : (
          <Text style={text.warning}>
            {api
              ? `Your ${FAMILY_LABEL[to]} accounts with room use an API key, which Paseo Subscriptions doesn't move work onto by itself${
                  setting
                    ? ` unless "Use paid APIs as a last resort" is on`
                    : `: start a ${FAMILY_LABEL[to]} agent and pick one from its account button`
                }.`
              : `No ${FAMILY_LABEL[to]} account has room right now.`}
          </Text>
        )}
        {error ? (
          <Text accessibilityRole="alert" style={text.danger}>
            {error}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
          <Button
            theme={theme}
            label="Not now"
            tooltip="Close without starting a new agent"
            tooltipAlign="end"
            onPress={close}
            disabled={busy}
          />
          <Button
            theme={theme}
            tone="primary"
            icon="GitFork"
            label={`Continue on ${FAMILY_LABEL[to]}`}
            tooltip={`Start a new ${FAMILY_LABEL[to]} agent with this conversation so far`}
            tooltipAlign="end"
            busy={busy}
            disabled={!target}
            onPress={() => void start()}
          />
        </View>
      </View>
    );
  };
}

/**
 * Confirmation for continuing a stopped Claude chat in a new agent on this host's OpenCode, offered
 * on every Claude agent's account button regardless of automatic forking. Model and thinking option
 * come from the plugin's settings; refusals (say, a saved model gone from the host's
 * catalog) show here.
 */
export function openCodeForkPopover(store: ZeroSubStore, agentId: string): ComponentType<PluginButtonContentProps> {
  // biome-ignore lint/correctness/noComponentHookFactories: The menu retains the selected component until the confirmation closes.
  return function OpenCodeForkPopover({ theme, close }: PluginButtonContentProps) {
    const toast = useToast();
    const text = useText(theme);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const start = async () => {
      setBusy(true);
      setError(null);
      try {
        const fork = await store.rpc(forkAgent, { agentId, destination: "opencode" });
        close();
        if (fork.delivery === "up-to-date") {
          toast.show("No update was sent: the OpenCode continuation already has everything from this agent.", {
            variant: "default",
            durationMs: 5_000,
          });
        } else if (fork.delivery === "found") {
          toast.show(
            `Found the existing OpenCode continuation “${fork.title}”. Nothing was sent; open that chat to inspect it.`,
            {
              variant: "default",
              durationMs: 5_000,
            },
          );
        } else if (fork.delivery === "uncertain") {
          toast.show(
            `The last handoff to “${fork.title}” couldn't be confirmed. Nothing more was sent; open that chat before retrying. To continue in a new chat instead, archive that one.`,
            {
              variant: "default",
              durationMs: 5_000,
            },
          );
        } else {
          toast.show(`Continuing on OpenCode in “${fork.title}”`, { variant: "success", durationMs: 5_000 });
        }
      } catch (failure) {
        setError(describe(failure));
        setBusy(false);
      }
    };

    return (
      <View style={{ gap: 12, maxWidth: 360 }}>
        <Text style={text.heading}>Continue on OpenCode?</Text>
        <Text style={text.body}>
          This starts a new OpenCode agent in this workspace with the conversation so far, using the OpenCode model and
          thinking option picked in Paseo Subscriptions's settings. It gets Plan or Build under this host's OpenCode
          permission policy. Build edits files and runs shell without asking, so it can allow more than Claude does.
          Claude's Auto classifier and sandbox rules aren't copied. This agent stays as it is.
        </Text>
        {error ? (
          <Text accessibilityRole="alert" style={text.danger}>
            {error}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
          <Button
            theme={theme}
            label="Not now"
            tooltip="Close without starting a new agent"
            tooltipAlign="end"
            onPress={close}
            disabled={busy}
          />
          <Button
            theme={theme}
            tone="primary"
            icon="GitFork"
            label="Continue on OpenCode"
            tooltip="Start a new OpenCode agent with this conversation so far"
            tooltipAlign="end"
            busy={busy}
            onPress={() => void start()}
          />
        </View>
      </View>
    );
  };
}
