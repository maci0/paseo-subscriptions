const clocks = new Map<string, Intl.DateTimeFormat>();
const MAX_CLOCKS = 32;

export const DAY_MS = 86_400_000;

export function localClock(zone: string): Intl.DateTimeFormat {
  const cached = clocks.get(zone);
  if (cached) return cached;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  while (clocks.size >= MAX_CLOCKS) {
    const oldest = clocks.keys().next().value;
    if (oldest === undefined) break;
    clocks.delete(oldest);
  }
  clocks.set(zone, clock);
  return clock;
}

/** Encode wall-clock fields as UTC so calendar arithmetic works across offset changes. */
export function localMinute(clock: Intl.DateTimeFormat | undefined, at: number): number {
  if (!clock) return (Math.floor(at / 60_000) - new Date(at).getTimezoneOffset()) * 60_000;
  let year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0;
  for (const { type, value } of clock.formatToParts(at)) {
    switch (type) {
      case "year":
        year = Number(value);
        break;
      case "month":
        month = Number(value);
        break;
      case "day":
        day = Number(value);
        break;
      case "hour":
        hour = Number(value);
        break;
      case "minute":
        minute = Number(value);
    }
  }
  return Date.UTC(year, month - 1, day, hour, minute);
}
