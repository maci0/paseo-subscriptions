import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AccountView } from "../shared/model";
import { DEFAULT_PREFERENCES } from "../shared/preferences";
import { required } from "../shared/required.test-support";
import { sampleState } from "../shared/sample-payloads.test-support";
import { AlertSender, dueAlerts, lapsedAlerts } from "./alerts";

const NOW = Date.parse("2026-11-24T17:00:00.000Z");
const base = required(sampleState.accounts[0]);
const prefs = DEFAULT_PREFERENCES;

function account(patch: Partial<AccountView>): AccountView {
  return { ...base, ...patch };
}

function withWindow(usedPercent: number, extra: Partial<NonNullable<AccountView["usage"]>> = {}): AccountView {
  return account({
    usage: {
      ...required(base.usage),
      windows: [{ id: "seven_day", label: "Weekly", usedPercent, resetsAt: "2026-11-30T00:00:00.000Z" }],
      ...extra,
    },
  });
}

it("alerts at the default threshold and not below it", () => {
  expect(dueAlerts([withWindow(84)], prefs, NOW)).toEqual([]);
  const [alert] = dueAlerts([withWindow(85)], prefs, NOW);
  expect(alert?.key).toBe("usage:claude-main:seven_day:2026-11-30T00:00:00.000Z");
  expect(alert?.title).toBe("Personal · Weekly at 85%");
  // The time is this computer's, and a phone may be elsewhere: the zone is named.
  const zone = new Date(NOW).toLocaleTimeString("en-US", { timeZoneName: "short" }).split(" ").at(-1);
  expect(alert?.body).toMatch(/^Resets .+\.$/);
  expect(alert?.body).toContain(required(zone));
});

it("uses per-account overrides, and 0 turns alerts off", () => {
  expect(dueAlerts([withWindow(60)], { ...prefs, usageAlerts: { "claude-main": 50 } }, NOW)).toHaveLength(1);
  expect(dueAlerts([withWindow(99)], { ...prefs, usageAlerts: { "claude-main": 0 } }, NOW)).toEqual([]);
  expect(dueAlerts([withWindow(99)], { ...prefs, usageAlert: 0 }, NOW)).toEqual([]);
});

it("alerts for an account that went straight to its limit, not for a signed-out one", () => {
  expect(dueAlerts([{ ...withWindow(100), status: "limited" }], prefs, NOW)).toHaveLength(1);
  expect(dueAlerts([{ ...withWindow(100), status: "signed_out" }], prefs, NOW)).toEqual([]);
});

it("ignores cached or failed readings", () => {
  expect(dueAlerts([withWindow(95, { cached: true })], prefs, NOW)).toEqual([]);
  expect(dueAlerts([withWindow(95, { error: "offline" })], prefs, NOW)).toEqual([]);
});

it("warns about a reset expiring within a day and a renewal tomorrow", () => {
  const resets = {
    available: 1,
    usableNow: true,
    blockedReason: null,
    expiresAt: "2026-11-25T12:00:00.000Z",
    refills: [],
    label: null,
  };
  const tomorrow = new Date(NOW + 86_400_000).toLocaleDateString("en-CA");
  const accounts = [
    withWindow(10, { resets }),
    account({ id: "later", usage: null, planSettings: { kind: "renewal", date: "2027-01-01", estimated: false } }),
    account({ id: "soon", usage: null, planSettings: { kind: "renewal", date: tomorrow, estimated: true } }),
  ];
  expect(dueAlerts(accounts, prefs, NOW).map((alert) => alert.key)).toEqual([
    "reset:claude-main:2026-11-25T12:00:00.000Z",
    `renewal:soon:${tomorrow}`,
  ]);
  expect(dueAlerts(accounts, { ...prefs, reminderAlerts: false }, NOW)).toEqual([]);
  const far = withWindow(10, { resets: { ...resets, expiresAt: "2026-11-26T18:00:00.000Z" } });
  expect(dueAlerts([far], prefs, NOW)).toEqual([]);
});

it("uses provider change and end dates unless a manual renewal replaces them", () => {
  const date = new Date(NOW + 86_400_000).toLocaleDateString("en-CA");
  const billing = { date, estimated: false, title: "Subscription ends" as const };
  const read = account({ usage: null, planSettings: undefined, billing });
  expect(dueAlerts([read], prefs, NOW)).toMatchObject([{ title: "Personal · Subscription ends tomorrow" }]);
  expect(dueAlerts([{ ...read, billing: { ...billing, title: "Plan change" } }], prefs, NOW)).toMatchObject([
    { title: "Personal · Plan change tomorrow" },
  ]);
  expect(
    dueAlerts([{ ...read, planSettings: { kind: "renewal", date: "2027-01-01", estimated: false } }], prefs, NOW),
  ).toEqual([]);
});

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "alerts-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeNotifications(results: PluginNotificationSendResult["status"][] = []) {
  const sent: PluginNotificationSendInput[] = [];
  return {
    sent,
    notifications: {
      async send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult> {
        sent.push(input);
        const status = results.shift() ?? "sent";
        return status === "sent"
          ? { status, notificationId: String(sent.length) }
          : status === "suppressed"
            ? { status, reason: "focused" }
            : { status };
      },
    },
  };
}

it("sends each alert once, across restarts, in a private file", async () => {
  const path = join(dir, "data", "alerts.json");
  const alerts = dueAlerts([withWindow(90)], prefs, NOW);
  const first = fakeNotifications();
  await new AlertSender(first.notifications, path).send(alerts, NOW);
  await new AlertSender(first.notifications, path).send(alerts, NOW + 60_000);
  expect(first.sent).toHaveLength(1);
  expect(first.sent[0]?.open).toEqual({ type: "screen", screenId: "accounts" });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "data")).mode & 0o777).toBe(0o700);
  expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).sent)).toEqual([required(alerts[0]).key]);
});

it("sends one alert per window period although its reset time jitters between readings", async () => {
  const sender = (fake: ReturnType<typeof fakeNotifications>) =>
    new AlertSender(fake.notifications, join(dir, "alerts.json"));
  const reading = (resetsAt: string) =>
    dueAlerts(
      [
        account({
          usage: {
            ...required(base.usage),
            windows: [{ id: "five_hour", label: "5-hour", usedPercent: 90, resetsAt }],
          },
        }),
      ],
      prefs,
      NOW,
    );
  const fake = fakeNotifications();
  await sender(fake).send(reading("2026-11-24T20:00:00.599Z"), NOW);
  await sender(fake).send(reading("2026-11-24T19:59:59.870Z"), NOW);
  expect(fake.sent).toHaveLength(1);
  await sender(fake).send(reading("2026-11-25T01:00:00.120Z"), NOW);
  expect(fake.sent).toHaveLength(2);
});

it("alerts again for a window without a reset time once it was below the threshold", async () => {
  const path = join(dir, "alerts.json");
  const fake = fakeNotifications();
  const check = async (usedPercent: number, extra: Partial<NonNullable<AccountView["usage"]>> = {}) => {
    const windows = [{ id: "seven_day", label: "Weekly", usedPercent, resetsAt: null }];
    const accounts = [withWindow(usedPercent, { windows, ...extra })];
    await new AlertSender(fake.notifications, path).send(
      dueAlerts(accounts, prefs, NOW),
      NOW,
      lapsedAlerts(accounts, prefs),
    );
  };
  await check(90);
  await check(95);
  await check(10, { cached: true });
  await check(10, { error: "offline" });
  await check(90);
  expect(fake.sent).toHaveLength(1);
  await check(10);
  await check(90);
  expect(fake.sent).toHaveLength(2);
});

it("doesn't alert again in a period whose reset time is known", () => {
  expect(lapsedAlerts([withWindow(10)], prefs)).toEqual([]);
});

it("keeps what was sent when a later send throws", async () => {
  const path = join(dir, "alerts.json");
  const fake = fakeNotifications();
  const failing = {
    async send(input: PluginNotificationSendInput) {
      if (fake.sent.length) throw new Error("daemon closed");
      return fake.notifications.send(input);
    },
  };
  const alerts = dueAlerts([withWindow(90), { ...withWindow(90), id: "second" }], prefs, NOW);
  await expect(new AlertSender(failing, path).send(alerts, NOW)).rejects.toThrow("daemon closed");
  await new AlertSender(fake.notifications, path).send(alerts, NOW);
  expect(fake.sent.map((sent) => sent.key)).toEqual(alerts.map((alert) => alert.key));
});

it("retries rate-limited sends and drops history after 60 days", async () => {
  const path = join(dir, "alerts.json");
  const alerts = dueAlerts([withWindow(90)], prefs, NOW);
  const fake = fakeNotifications(["rate_limited"]);
  const sender = new AlertSender(fake.notifications, path);
  await sender.send(alerts, NOW);
  await sender.send(alerts, NOW);
  await sender.send(alerts, NOW + 61 * 86_400_000);
  expect(fake.sent).toHaveLength(3);
});

it("starts empty from a malformed history file", async () => {
  const path = join(dir, "alerts.json");
  writeFileSync(path, "{not json");
  const fake = fakeNotifications();
  await new AlertSender(fake.notifications, path).send(dueAlerts([withWindow(90)], prefs, NOW), NOW);
  expect(fake.sent).toHaveLength(1);
});
