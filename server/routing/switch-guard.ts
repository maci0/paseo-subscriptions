/**
 * A backstop against runaway switching if limit detection misfires turn after turn. Only moves that
 * happened count, so a real limit can always move an agent.
 */
export class SwitchGuard {
  private readonly moves = new Map<string, number[]>();

  constructor(
    readonly limit = 4,
    readonly windowMs = 10 * 60_000,
  ) {}

  allows(agentId: string, now: number): boolean {
    return this.recent(agentId, now).length < this.limit;
  }

  note(agentId: string, now: number): void {
    const recent = this.recent(agentId, now);
    recent.push(now);
    this.moves.set(agentId, recent);
  }

  forget(agentId: string): void {
    this.moves.delete(agentId);
  }

  private recent(agentId: string, now: number): number[] {
    return this.moves.get(agentId)?.filter((at) => now - at < this.windowMs) ?? [];
  }
}
