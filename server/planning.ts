import { z } from "zod";
import type { Budget } from "../shared/planning";
import { run } from "./process";

export function cycleKey(budget: Budget, now: number): string {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: budget.zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Math.min(budget.day, new Date(Date.UTC(year, month, 0)).getUTCDate());
  const before = Number(parts.day) < day || (Number(parts.day) === day && parts.hour + ":" + parts.minute < budget.time);
  return new Date(Date.UTC(year, month - (before ? 2 : 1), 1)).toISOString().slice(0, 7);
}

const Endpoints = z.array(z.object({
  displayName: z.string().optional(), name: z.string(),
  trafficSplit: z.record(z.string(), z.number()).default({}),
  deployedModels: z.array(z.object({ id: z.string(), displayName: z.string().optional(), model: z.string() })).default([]),
}));

export async function vertexModels({ project, region }: { project: string; region: string }) {
  const result = await run("gcloud", ["ai", "endpoints", "list", "--project=" + project, "--region=" + region,
    "--quiet", "--format=json(name,displayName,deployedModels,trafficSplit)"], { timeoutMs: 15000 });
  if (result.code !== 0 || result.timedOut) throw new Error("Check gcloud on the daemon, its active project permissions and the region.");
  return Endpoints.parse(JSON.parse(result.stdout)).flatMap((endpoint) => endpoint.deployedModels.map((model) => ({
    name: model.displayName || model.model, endpoint: endpoint.displayName || endpoint.name,
    traffic: endpoint.trafficSplit[model.id] ?? 0,
  })));
}
