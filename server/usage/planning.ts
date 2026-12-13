import { z } from "zod";
import type { Budget } from "../../shared/model";
import { DAY_MS, localClock, localMinute } from "./local-time";
import { runVertexCloud } from "../providers/vertex";

export function cycleKey(budget: Budget, now: number): string {
  const clock = localClock(budget.zone);
  const wall = localMinute(clock, now);
  const local = new Date(wall);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const hour = Number(budget.time.slice(0, 2));
  const minute = Number(budget.time.slice(3));
  const day = Math.min(budget.day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  const cutoff = Date.UTC(year, month, day, hour, minute);
  let cycle = wall < cutoff ? -1 : 0;
  // A rollback can repeat the cutoff, including across midnight. Start at its first occurrence.
  const next = cycle === -1 ? cutoff : budget.day === 1 ? Date.UTC(year, month + 1, 1, hour, minute) : Infinity;
  if (next - wall < DAY_MS) {
    const yesterday = Math.floor(now / 60_000) * 60_000 - DAY_MS;
    const earlierCutoff = next - (localMinute(clock, yesterday) - yesterday);
    if (earlierCutoff <= now && localMinute(clock, earlierCutoff) === next) cycle++;
  }
  return new Date(Date.UTC(year, month + cycle, 1)).toISOString().slice(0, 7);
}

const Endpoints = z.array(
  z.object({
    displayName: z.string().optional(),
    name: z.string(),
    trafficSplit: z.record(z.string(), z.number()).default({}),
    deployedModels: z
      .array(z.object({ id: z.string(), displayName: z.string().optional(), model: z.string() }))
      .default([]),
  }),
);

export async function vertexModels({ project, region }: { project: string; region: string }, credentialsPath?: string) {
  const result = await runVertexCloud(
    [
      "ai",
      "endpoints",
      "list",
      `--project=${project}`,
      `--region=${region}`,
      "--quiet",
      "--format=json(name,displayName,deployedModels,trafficSplit)",
    ],
    credentialsPath,
  );
  if (result.code !== 0 || result.timedOut)
    throw new Error("Check gcloud, the region and the account’s permission to list Vertex AI endpoints.");
  return Endpoints.parse(JSON.parse(result.stdout)).flatMap((endpoint) =>
    endpoint.deployedModels.map((model) => ({
      name: model.displayName || model.model,
      endpoint: endpoint.displayName || endpoint.name,
      traffic: endpoint.trafficSplit[model.id] ?? 0,
    })),
  );
}
