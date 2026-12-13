import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { type AccountView, PlanSchema as ModelPlanSchema } from "./model";

/**
 * A billing zone in a named zone, not a fixed offset: `+02:00` would freeze the offset and start
 * cycles an hour late after the next DST change in the place the user meant.
 */
function namedZone(zone: string): boolean {
  if (/^[+-]\d{2}(?::?\d{2})?$/.test(zone)) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const PlanSchema = ModelPlanSchema.superRefine((plan, ctx) => {
  if (plan.kind === "budget" && !namedZone(plan.zone))
    ctx.addIssue({ code: "custom", path: ["zone"], message: "use a time zone name, not a fixed offset" });
});
export type Plan = z.infer<typeof PlanSchema>;
export type Budget = Extract<Plan, { kind: "budget" }>;

export const setPlan = defineRpc({
  name: "subscriptions.plan",
  input: z.object({ accountId: z.string(), plan: PlanSchema.nullable() }),
  output: z.object({ ok: z.literal(true) }),
});

export const discoverVertex = defineRpc({
  name: "subscriptions.vertex",
  input: z.object({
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
          const day = /^\d{4}-\d{2}-\d{2}$/.test(reset.expiresAt)
            ? reset.expiresAt
            : new Date(at).toLocaleDateString("en-CA");
          actions.push({ at, text: `${account.label} · Banked reset expires ${day}` });
        } else count++;
      }
    }
    if (plan?.kind === "budget" && account.spent != null && account.spent >= plan.usd * 0.8) {
      if (actions)
        actions.push({
          at: now,
          text: `${account.label} · Review API spend ($${account.spent.toFixed(2)} of $${plan.usd})`,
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
