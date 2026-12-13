import type { Usage, UsageWindow } from "../../shared/model";

/** How long a ChatGPT plan's two windows are, in minutes, as Codex reports them in `windowDurationMins`. */
export const FIVE_HOUR_MINUTES = 300;
export const WEEK_MINUTES = 10_080;

/** The 5-hour window: Codex says how long its windows are, Claude's is known by id. */
export function fiveHourWindow(usage: Usage): UsageWindow | undefined {
  return (
    usage.windows.find((window) => window.minutes === FIVE_HOUR_MINUTES) ??
    usage.windows.find((window) => window.minutes == null && (window.id === "five_hour" || window.id === "primary"))
  );
}

export function weeklyWindow(usage: Usage): UsageWindow | undefined {
  return (
    usage.windows.find((window) => window.minutes === WEEK_MINUTES) ??
    usage.windows.find((window) => window.minutes == null && (window.id === "seven_day" || window.id === "secondary"))
  );
}
