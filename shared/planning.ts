import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { type AccountView, PlanSchema } from "./model";

export const setPlan = defineRpc({
  name: "subscriptions.plan",
  input: z.strictObject({ accountId: z.string(), plan: PlanSchema.nullable() }),
  output: z.object({ ok: z.literal(true) }),
});

export const discoverVertex = defineRpc({
  name: "subscriptions.vertex",
  input: z.strictObject({
    project: z
      .string()
      .trim()
      .regex(/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/),
    region: z
      .string()
      .trim()
      .regex(/^[a-z]+-[a-z]+\d{1,2}$/),
  }),
  output: z.array(z.object({ name: z.string(), endpoint: z.string(), traffic: z.number() })),
});

export function nextActions(accounts: AccountView[], now: number): string[];
export function nextActions(accounts: AccountView[], now: number, countOnly: true): number;
export function nextActions(accounts: AccountView[], now: number, countOnly = false): string[] | number {
  const actions: { at: number; text: string }[] | undefined = countOnly ? undefined : [];
  let count = 0;
  for (const account of accounts) {
    const plan = account.planSettings;
    if (plan?.kind === "renewal") {
      if (actions)
        actions.push({
          at: Date.parse(plan.date),
          text: `${account.label} · Review ${plan.estimated ? "estimated " : ""}renewal on ${plan.date}`,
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
          const day = reset.expiresAt.length === 10 ? reset.expiresAt : new Date(at).toLocaleDateString("en-CA");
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
      if (actions)
        actions.push({
          at: now,
          // `toFixed` prints exponential from 1e21 on; a corrupt huge spend reads as unknown.
          text: `${account.label} · Review API spend ($${account.spent >= 1e21 ? Math.trunc(account.spent).toLocaleString("en-US") : account.spent.toFixed(2)} of $${plan.usd})`,
        });
      else count++;
    }
    const usage = account.usage;
    if (account.status !== "ready" || !usage || usage.error || usage.cached) continue;
    for (const window of usage.windows) {
      if (window.usedPercent >= 80 || !window.resetsAt) continue;
      const at = Date.parse(window.resetsAt);
      if (at > now && at - now <= 86400000) {
        if (actions)
          actions.push({
            at,
            text: `${account.label} · ${window.label} has ${Math.round(100 - window.usedPercent)}% left until ${new Date(at).toLocaleString()}`,
          });
        else count++;
      }
    }
  }
  return actions?.sort((a, b) => a.at - b.at).map((entry) => entry.text) ?? count;
}
