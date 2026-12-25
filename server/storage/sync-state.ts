// When each home last synced. Apart from `homes.ts` so `runtime/main-proxy.ts` can clear the records
// when main's settings change, without an import cycle.

/**
 * A home synced this recently isn't synced again. Kept below the service's 30-second upkeep interval
 * (`UPKEEP_MS`): a sync is stamped when it ends, so with an equal TTL the next tick would skip the home.
 */
const SYNC_TTL_MS = 25_000;
/** Sync records for homes that no longer exist would otherwise accumulate for the daemon's lifetime. */
export const SYNC_STATE_MAX = 512;

export const lastSync = new Map<string, number>();

/** Records a sync, dropping the oldest records past the bound (a dropped record only re-syncs sooner). */
export function markSynced(home: string): void {
  lastSync.delete(home);
  lastSync.set(home, Date.now());
  while (lastSync.size > SYNC_STATE_MAX) {
    const oldest = lastSync.keys().next().value;
    if (oldest === undefined) break;
    lastSync.delete(oldest);
  }
}

/** Next sync of every home runs in full: main's files, which theirs are made from, changed. */
export function forgetSyncs(): void {
  lastSync.clear();
}

/** Whether `home` synced within the TTL (and no `force` is asked). */
export function recentlySynced(home: string, force: boolean): boolean {
  const last = lastSync.get(home);
  return !force && last !== undefined && Date.now() - last < SYNC_TTL_MS;
}
