import type { PluginBeforeRequests, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { ACCOUNT_METADATA_KEY, type Family } from "../../shared/model";
import {
  type Binding,
  type ConversationMemberPin,
  findAccount,
  type NextAgentPick,
  type StoredAccount,
  type StoredState,
} from "../storage/state";

/** What the registry says of a thread's account: its binding, and its entries in continuations. */
export interface ThreadPin {
  binding: Binding;
  members: ConversationMemberPin[];
}

/** Puts a thread's binding back, and its account in every continuation record that has it. */
export function applyThreadPin(draft: StoredState, agentId: string, { binding, members }: ThreadPin): void {
  draft.bindings[agentId] = binding;
  const saved = new Map(members.map((pin) => [pin.chainId, pin]));
  const account = findAccount(draft, binding.accountId);
  for (const [chainId, chain] of Object.entries(draft.continuations)) {
    const member = chain.members[agentId];
    // A record made after the pin was saved has no entry in it.
    const pin = saved.get(chainId) ?? (account && { ...account, accountId: account.id });
    if (!member || !pin) continue;
    member.accountId = pin.accountId;
    member.identity = pin.identity;
    member.email = pin.email;
  }
}

/**
 * The account a thread's session runs on or, for a closed chat, last ran on: the one it's bound to, or came
 * from while its move waits. Undefined when neither is on record.
 */
export function threadOn(state: StoredState, agentId: string): string | undefined {
  const { accountId, unproven } = state.bindings[agentId] ?? {};
  return state.sessions[agentId]?.accountId ?? (unproven ? (unproven.ranOn ?? unproven.fromAccountId) : accountId);
}

/** Drops an ended session's record, noting for a Codex thread's unproven move which account it ran on. */
export function endSession(state: StoredState, agentId: string): void {
  const unproven = state.bindings[agentId]?.unproven;
  const session = state.sessions[agentId];
  if (unproven && session) unproven.ranOn = session.accountId;
  delete state.sessions[agentId];
}

export function sameBinding(a: Binding | undefined, b: Binding | undefined): boolean {
  return a?.accountId === b?.accountId && a?.at === b?.at;
}

/** How long a "next new agent" pick waits to be used. */
export const NEXT_PICK_MS = 10 * 60_000;

export function nextPickUntil(state: StoredState, accountId: string, family: Family, now: number): string | null {
  const pick = state.nextAgent?.[family];
  return pick && pick.accountId === accountId && Date.parse(pick.until) > now ? pick.until : null;
}

export function samePick(a: NextAgentPick | null | undefined, b: NextAgentPick | null | undefined): boolean {
  return a?.accountId === b?.accountId && a?.until === b?.until;
}

/** Forgets the "next new agent" pick of an account that can't take agents any more. */
export function dropNextPick(state: StoredState, account: StoredAccount): void {
  if (state.nextAgent[account.family]?.accountId === account.id) state.nextAgent[account.family] = null;
}

/**
 * Whether a session may take the "next new agent" pick: one of the user's own agents, which always
 * open in a workspace. Paseo's helpers for branch names, commit messages and PR text open in none, and
 * a helper hidden from tabs and lists is a background agent.
 */
export function takesNextPick(request: PluginSessionOpenRequest): boolean {
  return request.purpose === "interactive" && Boolean(request.workspaceId) && !request.background;
}

/** The requested model, for the first session, which opens before the agent can be looked up. */
export const CREATED_MODEL_METADATA_KEY = "subscriptions.created-model";

export type AgentCreateRequest = PluginBeforeRequests["agent.create"];

function metadataString(request: PluginSessionOpenRequest | AgentCreateRequest, key: string): string | undefined {
  const value = request.metadata?.[key];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * The account named in a new agent's metadata: the one its composer's account control was set to
 * before the agent existed.
 */
export function requestedAccount(request: PluginSessionOpenRequest | AgentCreateRequest): string | undefined {
  return metadataString(request, ACCOUNT_METADATA_KEY);
}
