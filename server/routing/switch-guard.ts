/**
 * Guard against repeated false limits. Count only completed
 * moves so real limits can still trigger switches.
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
    // A move stamped after `now` (clock stepped back) is not recent in this reading, but keep it
    // stored until the clock passes its window: dropping it would forget a completed switch.
    const stored = this.moves.get(agentId);
    const recent = stored?.filter((at) => at <= now && now - at < this.windowMs) ?? [];
    const kept = stored?.filter((at) => at > now) ?? [];
    // An agent whose moves all expired (next move, or archived without forget) must not keep
    // an entry for the daemon's lifetime: drop it once its window has passed.
    if (recent.length === 0 && kept.length === 0) this.moves.delete(agentId);
    else this.moves.set(agentId, [...recent, ...kept]);
    return recent;
  }
}
