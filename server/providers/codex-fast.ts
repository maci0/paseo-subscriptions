import type { PluginHookContext } from "@getpaseo/plugin/server";
import { codexFastLive } from "../../shared/codex-fast-date";
import { capsAccount } from "../../shared/format";
import { CODEX_FAST_METADATA_KEY, type Usage, WEEK_NEARLY_USED_PERCENT } from "../../shared/model";
import { isUsable } from "../storage/eligibility";
import type { StoredAccount } from "../storage/state";
import { weeklyWindow } from "../usage/windows";

const MAX_READING_AGE_MS = 30 * 60_000;

type Paseo = PluginHookContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type AgentSnapshot = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

/** What the speed rules read of an agent's snapshot, or of the controls a provider lists for a draft. */
export type CodexSpeedState = Partial<Pick<AgentSnapshot, "metadata" | "controls" | "options">>;

/** Use account/rateLimits windows current at this instant, including any user-set quota ceiling. */
export function canUseCodexFast(account: StoredAccount | undefined, usage: Usage | undefined, now: number): boolean {
  if (
    account?.family !== "codex" ||
    account.auth !== "subscription" ||
    !usage ||
    usage.error ||
    usage.cached ||
    !isUsable(account, now, null, usage)
  )
    return false;
  if (!codexFastLive(account.codexFastUntil, account.codexFastZone, now)) return false;
  if (!(Date.parse(usage.fetchedAt) > now - MAX_READING_AGE_MS)) return false;
  const weekly = weeklyWindow(usage);
  const windows = usage.windows.filter(capsAccount);
  return (
    windows.length > 0 &&
    windows.every(
      (window) =>
        (window.resetsAt ? Date.parse(window.resetsAt) > now : window.usedPercent === 0) &&
        window.usedPercent < (window === weekly ? WEEK_NEARLY_USED_PERCENT : 100),
    )
  );
}

export function codexFastChoice(state: CodexSpeedState): string | undefined {
  const tier = state.controls?.find((control) => control.key === "service_tier");
  if (tier?.type !== "select") return undefined;
  return tier.choices.find((choice) => choice.value === "fast" || choice.label.toLowerCase() === "fast")?.value;
}

export function standardSpeed(state: CodexSpeedState): boolean {
  const tier = state.options?.service_tier;
  return tier == null || tier === "default";
}

/** Remember our change before writing it, so an interrupted write can still be undone. */
export async function syncCodexSpeed(
  agent: Pick<AgentHandle, "setMetadata" | "setOptions">,
  state: CodexSpeedState,
  enable: boolean,
): Promise<void> {
  const managed = state.metadata?.[CODEX_FAST_METADATA_KEY] === true;
  const choice = codexFastChoice(state);
  if (enable && choice && standardSpeed(state)) {
    if (!managed) await agent.setMetadata({ [CODEX_FAST_METADATA_KEY]: true });
    await agent.setOptions({ service_tier: "fast" });
  } else if (!enable && managed && state.options) {
    const tier = state.options.service_tier;
    if (tier === "fast" || (choice !== undefined && tier === choice)) {
      await agent.setOptions({ service_tier: "default" });
    }
    await agent.setMetadata({ [CODEX_FAST_METADATA_KEY]: null });
  }
}
