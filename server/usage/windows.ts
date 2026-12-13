import { FIVE_HOUR_MINUTES, WEEK_MINUTES, type Usage, type UsageWindow } from "../../shared/model";

export { FIVE_HOUR_MINUTES, WEEK_MINUTES };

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
