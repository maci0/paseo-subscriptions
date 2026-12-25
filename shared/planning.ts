import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { formatUsd } from "./format";
import { type AccountView, type Billing, CloudProjectSchema, CloudRegionSchema, IdSchema, PlanSchema } from "./model";

export const setPlan = defineRpc({
  name: "subscriptions.plan",
  input: z.strictObject({ accountId: IdSchema, plan: PlanSchema.nullable() }),
  output: z.object({ ok: z.literal(true) }),
});

export const discoverVertex = defineRpc({
  name: "subscriptions.vertex",
  input: z.strictObject({
    project: CloudProjectSchema,
    region: CloudRegionSchema,
    accountId: IdSchema.optional(),
  }),
  output: z.array(z.object({ name: z.string(), endpoint: z.string(), traffic: z.number() })),
});

/** The local calendar day of an instant, as YYYY-MM-DD. */
export function localDay(at: number): string {
  const day = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

/** A manual date replaces the provider's entire billing event, including its note. */
export function billingFor({ planSettings: plan, billing }: AccountView): Billing | undefined {
  return plan?.kind === "renewal" ? plan : billing;
}

export function nextActions(accounts: AccountView[], now: number): string[];
export function nextActions(accounts: AccountView[], now: number, countOnly: true): number;
export function nextActions(accounts: AccountView[], now: number, countOnly = false): string[] | number {
  const actions: { at: number; text: string }[] | undefined = countOnly ? undefined : [];
  let count = 0;
  const today = localDay(now);
  for (const account of accounts) {
    const plan = account.planSettings;
    const renewal = billingFor(account);
    if (renewal && renewal.date >= today) {
      if (actions)
        actions.push({
          at: Date.parse(renewal.date),
          text: `${account.label} · ${renewal.title ?? (renewal.estimated ? "Review estimated renewal" : "Review renewal")} on ${renewal.date}`,
        });
      else count++;
    }
    const reset = account.usage?.resets;
    if (reset?.available && reset.expiresAt) {
      const at = Date.parse(reset.expiresAt);
      if (at > now && at - now <= 7 * 86400000) {
        if (actions) {
          // An instant's day is its UTC date only at UTC: a 02:00Z expiry is the previous
          // evening west of UTC. A date-only value is already a day, so it stays verbatim.
          const day = reset.expiresAt.length === 10 ? reset.expiresAt : localDay(at);
          actions.push({ at, text: `${account.label} · Banked reset expires ${day}` });
        } else count++;
      }
    }
    // Compare as spent*5 >= usd*4: `usd * 0.8` is 2.4000000000000004 for a $3 budget, so $2.40 spent would not warn.
    if (
      plan?.kind === "budget" &&
      account.spent != null &&
      Number.isFinite(account.spent) &&
      account.spent * 5 >= plan.usd * 4
    ) {
      // `formatUsd` keeps two decimals at any magnitude; `toFixed` prints exponential from 1e21.
      if (actions)
        actions.push({
          at: now,
          text: `${account.label} · Review API spend (${formatUsd(account.spent)} of ${formatUsd(plan.usd)})`,
        });
      else count++;
    }
    const usage = account.usage;
    if (account.status !== "ready" || !usage || usage.error || usage.cached) continue;
    for (const window of usage.windows) {
      const left = (account.quotaCeilings?.[window.id] ?? 100) - window.usedPercent;
      if (left <= 20 || !window.resetsAt) continue;
      const at = Date.parse(window.resetsAt);
      if (at > now && at - now <= 86400000) {
        if (actions)
          actions.push({
            at,
            text: `${account.label} · ${window.label} has ${Math.round(left)}% left until ${new Date(at).toLocaleString()}`,
          });
        else count++;
      }
    }
  }
  return actions?.sort((a, b) => a.at - b.at).map((entry) => entry.text) ?? count;
}
