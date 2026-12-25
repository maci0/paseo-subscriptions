import { join } from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { AccountView, UsageWindow } from "../shared/model";
import { billingFor, localDay } from "../shared/planning";
import type { Preferences } from "../shared/preferences";
import { readJson, writeJsonAtomic } from "./storage/json-file";
import { dataDir } from "./storage/paths";
import { describeError } from "./storage/redact";
import { SAME_PERIOD_MS } from "./usage/history";

const DAY_MS = 86_400_000;
export const ALERT_INTERVAL_MS = 5 * 60_000;
/** Sent keys older than this are dropped; every alert's window, reset or renewal has passed by then. */
const KEEP_MS = 60 * DAY_MS;

type Alert = { key: string; title: string; body: string };
type UsagePrefs = Pick<Preferences, "usageAlert" | "usageAlerts">;

const thresholdOf = (account: AccountView, prefs: UsagePrefs): number =>
  prefs.usageAlerts[account.id] ?? prefs.usageAlert;

const usageKey = (account: AccountView, window: UsageWindow): string =>
  `usage:${account.id}:${window.id}:${window.resetsAt ?? ""}`;

/** The windows usage alerts go by: none for an account not in use, or a cached or failed reading. */
function liveWindows({ status, usage }: AccountView): readonly UsageWindow[] {
  return (status === "ready" || status === "limited") && usage && !usage.error && !usage.cached ? usage.windows : [];
}

/** An instant in this computer's time zone, which is named: the notification may show in another one. */
function localTime(at: string): string {
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** Whether an alert for this key's window period was sent. Providers jitter a period's reset time between readings. */
function wasSent(sent: Readonly<Record<string, number>>, key: string): boolean {
  if (sent[key] !== undefined) return true;
  const resetsAt = key.startsWith("usage:") ? /:(\d{4}-\d{2}-\d{2}T.*)$/.exec(key)?.[1] : undefined;
  if (!resetsAt) return false;
  const prefix = key.slice(0, -resetsAt.length);
  const at = Date.parse(resetsAt);
  return Object.keys(sent).some(
    (other) => other.startsWith(prefix) && Math.abs(Date.parse(other.slice(prefix.length)) - at) <= SAME_PERIOD_MS,
  );
}

/**
 * Alerts due now. Each key names one window period, reset or renewal, so a sent key never repeats
 * for it. Cached or failed readings raise no usage alerts.
 */
export function dueAlerts(
  accounts: readonly AccountView[],
  prefs: UsagePrefs & Pick<Preferences, "reminderAlerts">,
  now: number,
): Alert[] {
  const alerts: Alert[] = [];
  const day = new Date(now);
  const tomorrow = localDay(day.setDate(day.getDate() + 1));
  for (const account of accounts) {
    const threshold = thresholdOf(account, prefs);
    if (threshold > 0) {
      for (const window of liveWindows(account)) {
        if (window.usedPercent < threshold) continue;
        alerts.push({
          key: usageKey(account, window),
          title: `${account.label} · ${window.label} at ${Math.round(window.usedPercent)}%`,
          body: window.resetsAt ? `Resets ${localTime(window.resetsAt)}.` : `Alert threshold ${threshold}%.`,
        });
      }
    }
    if (!prefs.reminderAlerts) continue;
    const reset = account.usage?.resets;
    if (reset?.available && reset.expiresAt) {
      const at = Date.parse(reset.expiresAt);
      if (at > now && at - now <= DAY_MS)
        alerts.push({
          key: `reset:${account.id}:${reset.expiresAt}`,
          title: `${account.label} · Banked reset expires soon`,
          body: `Use it before ${localTime(reset.expiresAt)}.`,
        });
    }
    const plan = billingFor(account);
    if (plan?.date === tomorrow)
      alerts.push({
        key: `renewal:${account.id}:${plan.date}`,
        title: `${account.label} · ${plan.title ?? (plan.estimated ? "Estimated renewal" : "Renewal")} tomorrow`,
        body: `Review the subscription before ${plan.date}.`,
      });
  }
  return alerts;
}

/**
 * Keys of windows without a reset time that are below the threshold. Their key is the same in every
 * period, so it has to be forgotten for the next one to alert.
 */
export function lapsedAlerts(accounts: readonly AccountView[], prefs: UsagePrefs): string[] {
  return accounts.flatMap((account) =>
    liveWindows(account)
      .filter((window) => !window.resetsAt && window.usedPercent < thresholdOf(account, prefs))
      .map((window) => usageKey(account, window)),
  );
}

const SentFileSchema = z.object({ sent: z.record(z.string(), z.number()) });

function alertsPath(): string {
  return join(dataDir(), "alerts.json");
}

/**
 * Sends due alerts once each. Sent keys persist in `alerts.json` (0600, atomic) across restarts;
 * a missing or unreadable file starts empty. Suppressed and rate-limited sends retry next pass.
 * `lapsed` keys (see `lapsedAlerts`) are forgotten, so their alert can be sent again.
 */
export class AlertSender {
  private sent: Record<string, number> | null = null;
  /** `sent` holds changes the file doesn't. */
  private unsaved = false;
  private running = false;

  constructor(
    private readonly notifications: PluginNotifications,
    private readonly path: string = alertsPath(),
  ) {}

  async send(alerts: readonly Alert[], now: number, lapsed: readonly string[] = []): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const sent = await this.load();
      for (const [key, at] of Object.entries(sent))
        if (now - at > KEEP_MS || lapsed.includes(key)) {
          delete sent[key];
          this.unsaved = true;
        }
      try {
        for (const alert of alerts) {
          if (wasSent(sent, alert.key)) continue;
          const result = await this.notifications.send({
            ...alert,
            open: { type: "screen", screenId: "accounts" },
          });
          if (result.status === "sent" || result.status === "deduplicated") {
            sent[alert.key] = now;
            this.unsaved = true;
          }
        }
      } finally {
        if (this.unsaved) {
          await writeJsonAtomic(this.path, { sent });
          this.unsaved = false;
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async load(): Promise<Record<string, number>> {
    if (this.sent) return this.sent;
    let sent: Record<string, number> = {};
    try {
      const parsed = SentFileSchema.safeParse(await readJson(this.path));
      if (parsed.success) sent = parsed.data.sent;
    } catch (error) {
      console.error("[Paseo Subscriptions] could not read alert history; starting empty", describeError(error));
    }
    this.sent = sent;
    return sent;
  }
}
