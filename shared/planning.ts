import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { AccountView } from "./model";

export const PlanSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("renewal"), date: z.iso.date(), estimated: z.boolean() }),
  z.object({
    // Finite caps stop `tokens * rate` in the ledger from overflowing to a non-finite `spent` (which JSON stores as null).
    kind: z.literal("budget"),
    usd: z.number().finite().positive().max(1e12),
    day: z.number().int().min(1).max(31),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    zone: z.string().trim().min(1).max(80),
    input: z.number().finite().nonnegative().max(1e9),
    output: z.number().finite().nonnegative().max(1e9),
    cachedInput: z.number().finite().nonnegative().max(1e9),
    cacheWrite: z.number().finite().nonnegative().max(1e9),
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
        if (actions)
          actions.push({ at, text: `${account.label} · Banked reset expires ${reset.expiresAt.slice(0, 10)}` });
        else count++;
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
