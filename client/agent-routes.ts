import type { AgentRoute, StateView } from "../shared/model";

const byAgent = new WeakMap<readonly AgentRoute[], Map<string, AgentRoute>>();

/** Returns `agentId`'s route, indexed once per `state.agents` array. */
export function routeOf(state: StateView, agentId: string): AgentRoute | undefined {
  let index = byAgent.get(state.agents);
  if (!index) {
    index = new Map(state.agents.map((route) => [route.agentId, route]));
    byAgent.set(state.agents, index);
  }
  return index.get(agentId);
}

function parseCursor(since: string | undefined): { id: string; revision: number } | null {
  const [id, revision, ...rest] = since?.split(".") ?? [];
  if (!id || !revision || rest.length > 0 || !/^\d+$/.test(revision)) return null;
  return { id, revision: Number(revision) };
}

/** Merges a delta response (`agentsGone` present) over `known.agents`, preserving array identity when unchanged. */
export function withEveryAgent(known: StateView | null, next: StateView): StateView {
  const { agentsGone, ...state } = next;
  if (!agentsGone || !known) return next;
  const knownCursor = parseCursor(known.agentsSince);
  const nextCursor = parseCursor(next.agentsSince);
  if (knownCursor && nextCursor && knownCursor.id === nextCursor.id && nextCursor.revision < knownCursor.revision) {
    return { ...state, agents: known.agents, agentsSince: known.agentsSince };
  }
  if (agentsGone.length === 0 && next.agents.length === 0) return { ...state, agents: known.agents };
  const rows = new Map(known.agents.map((route) => [route.agentId, route]));
  for (const agentId of agentsGone) rows.delete(agentId);
  for (const route of next.agents) rows.set(route.agentId, route);
  return { ...state, agents: [...rows.values()] };
}
