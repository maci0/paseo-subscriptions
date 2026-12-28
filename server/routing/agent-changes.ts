import { randomUUID } from "node:crypto";
import type { AgentRoute, StateView } from "../../shared/model";

/** Max departed agent IDs remembered; older cursors fall back to a full list. */
const MAX_GONE = 5_000;

/**
 * Turns full `subscriptions.state` answers into deltas since `agentsSince`. Clients that echo
 * `agentsSince` receive only changed `agents` rows plus `agentsGone`; unknown or expired cursors
 * receive the full `agents` list.
 */
export class AgentChanges {
  private readonly id = randomUUID().slice(0, 8);
  private revision = 0;
  private readonly rows = new Map<string, { json: string; revision: number }>();
  private readonly gone = new Map<string, number>();
  private oldest = 0;
  private latestSeq = 0;

  constructor(private readonly maxGone = MAX_GONE) {}

  answer(view: StateView, since?: string, seq?: number): StateView {
    if (seq !== undefined) {
      if (seq < this.latestSeq) return view;
      this.latestSeq = seq;
    }
    this.note(view.agents);
    const agentsSince = `${this.id}.${this.revision}`;
    const from = this.revisionOf(since);
    if (from === null) return { ...view, agentsSince };
    return {
      ...view,
      agentsSince,
      agents: view.agents.filter((route) => (this.rows.get(route.agentId)?.revision ?? 0) > from),
      agentsGone: [...this.gone].filter(([, revision]) => revision > from).map(([agentId]) => agentId),
    };
  }

  private note(routes: readonly AgentRoute[]): void {
    const next = this.revision + 1;
    let changed = false;
    const listed = new Set<string>();
    for (const route of routes) {
      listed.add(route.agentId);
      const json = JSON.stringify(route);
      if (this.rows.get(route.agentId)?.json === json) continue;
      this.rows.set(route.agentId, { json, revision: next });
      this.gone.delete(route.agentId);
      changed = true;
    }
    for (const agentId of this.rows.keys()) {
      if (listed.has(agentId)) continue;
      this.rows.delete(agentId);
      this.gone.set(agentId, next);
      changed = true;
    }
    for (const [agentId, revision] of this.gone) {
      if (this.gone.size <= this.maxGone) break;
      this.gone.delete(agentId);
      this.oldest = revision;
    }
    if (changed) this.revision = next;
  }

  private revisionOf(since: string | undefined): number | null {
    const [id, revision, ...rest] = since?.split(".") ?? [];
    if (id !== this.id || !revision || rest.length > 0 || !/^\d+$/.test(revision)) return null;
    const from = Number(revision);
    return from >= this.oldest && from <= this.revision ? from : null;
  }
}
