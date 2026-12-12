import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { AccountView } from "./model";

export const PlanSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("renewal"), date: z.iso.date(), estimated: z.boolean() }),
  z.object({
    kind: z.literal("budget"), usd: z.number().positive(), day: z.number().int().min(1).max(31),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), zone: z.string().trim().min(1).max(80),
    input: z.number().nonnegative(), output: z.number().nonnegative(),
    cachedInput: z.number().nonnegative(), cacheWrite: z.number().nonnegative(),
  }),
]);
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
    project: z.string().trim().regex(/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/),
    region: z.string().trim().regex(/^[a-z]+-[a-z]+\d{1,2}$/),
  }),
  output: z.array(z.object({ name: z.string(), endpoint: z.string(), traffic: z.number() })),
});

export function nextActions(accounts: AccountView[], now: number): string[] {
  const actions: { at: number; text: string }[] = [];
  for (const account of accounts) {
    const label = account.label;
    const plan = account.planSettings;
    if (plan?.kind === "renewal") {
      const at = Date.parse(plan.date);
      actions.push({ at, text: label + " · Review " + (plan.estimated ? "estimated " : "") + "renewal on " + plan.date });
    }
    const reset = account.usage?.resets;
    if (reset?.available && reset.expiresAt) {
      const at = Date.parse(reset.expiresAt);
      if (at > now && at - now <= 7 * 86400000) actions.push({ at, text: label + " · Banked reset expires " + reset.expiresAt.slice(0, 10) });
    }
    if (plan?.kind === "budget" && account.spent != null && account.spent >= plan.usd * 0.8) {
      actions.push({ at: now, text: label + " · Review API spend ($" + account.spent.toFixed(2) + " of $" + plan.usd + ")" });
    }
    if (account.status !== "ready" || account.usage?.error || account.usage?.cached) continue;
    for (const window of account.usage?.windows ?? []) {
      const at = Date.parse(window.resetsAt ?? "");
      if (at > now && at - now <= 86400000 && window.usedPercent < 80) {
        actions.push({ at, text: label + " · " + window.label + " has " + Math.round(100 - window.usedPercent) + "% left until " + new Date(at).toLocaleString() });
      }
    }
  }
  return actions.sort((a, b) => a.at - b.at).map((entry) => entry.text);
}
