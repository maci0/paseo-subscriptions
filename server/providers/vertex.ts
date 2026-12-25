import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { CloudProjectSchema, VertexPathSchema } from "../../shared/model";
import { run } from "../runtime/run-command";
import { CLAUDE_OVERRIDING_ENV } from "../storage/account-files";
import { homesDir, within } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import type { StoredAccount } from "../storage/state";
import { piHomeEnv } from "./pi";
import { vertexAntigravityEnv } from "./vertex-agy";
import { vertexClientEnv } from "./vertex-clients";

const ServiceAccount = z.object({
  type: z.literal("service_account"),
  project_id: CloudProjectSchema,
  client_email: z.string().endsWith(".gserviceaccount.com"),
  token_uri: z.literal("https://oauth2.googleapis.com/token"),
  universe_domain: z.literal("googleapis.com").optional(),
  private_key: z.string().startsWith("-----BEGIN PRIVATE KEY-----"),
});

// A service account check must neither use nor populate the active gcloud token cache.
async function runVertexCloud(args: string[], credentialsPath?: string) {
  if (!credentialsPath) return run("gcloud", args, { timeoutMs: 15000 });
  const config = await mkdtemp(join(tmpdir(), "paseo-vertex-"));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^CLOUDSDK_(?:AUTH_|API_ENDPOINT_OVERRIDES_|CORE_(?:ACCOUNT|UNIVERSE_DOMAIN)$)/i.test(key),
      ),
    );
    return await run("gcloud", args, {
      timeoutMs: 15000,
      env: {
        ...env,
        CLOUDSDK_CONFIG: config,
        CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: credentialsPath,
        CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "true",
        CLOUDSDK_CORE_DISABLE_USAGE_REPORTING: "true",
      },
    });
  } finally {
    await rm(config, { recursive: true, force: true });
  }
}

export async function readVertexFile(path = process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  if (!path || (!isAbsolute(path) && !path.startsWith("~/")) || !VertexPathSchema.safeParse(path).success)
    throw new Error("Enter the path to a service account JSON file on the daemon host.");
  const requestedPath = path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(path);
  const homes = homesDir();
  const outsideHomes = (file: string, directory: string) => {
    if (within(file, directory)) throw new Error("Choose a service account JSON file outside managed account folders.");
  };
  outsideHomes(requestedPath, homes);
  const file = await lstat(requestedPath).catch(() => null);
  if (!file?.isFile() || file.size > 65536)
    throw new Error("Choose a regular service account JSON file on the daemon host.");
  const credentialsPath = await realpath(requestedPath).catch(() => null);
  if (!credentialsPath) throw new Error("Choose a regular service account JSON file on the daemon host.");
  outsideHomes(credentialsPath, await realpath(homes).catch(() => homes));
  const key = await readFile(credentialsPath, "utf8")
    .then((raw) => ServiceAccount.parse(JSON.parse(raw)))
    .catch(() => null);
  if (!key) throw new Error("Choose a Google service account key file. Other credential types aren't supported.");
  return { credentialsPath, project: key.project_id, email: key.client_email };
}

export async function checkVertexFile(path?: string) {
  const file = await readVertexFile(path);
  const result = await runVertexCloud(["auth", "print-access-token", "--quiet"], file.credentialsPath);
  if (result.timedOut || result.code !== 0 || !result.stdout.trim())
    throw new Error(
      result.code === null && !result.timedOut
        ? "Install gcloud on the daemon host to verify this account."
        : "Google sign-in failed. Check the service account key and the host's connection.",
    );
  return file;
}

export async function vertexEnv(account: StoredAccount, home: string, cwd?: string) {
  const settings = account.vertex;
  if (!settings) throw new Error("Missing Vertex AI settings.");
  switch (account.family) {
    case "antigravity":
      return vertexAntigravityEnv(home, settings);
    case "pi":
      return { ...(await piHomeEnv(home, cwd)), ...vertexClientEnv("pi", settings) };
    case "claude":
      return {
        CLAUDE_CONFIG_DIR: home,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: home,
        ...Object.fromEntries(CLAUDE_OVERRIDING_ENV.map((key) => [key, ""])),
        ANTHROPIC_BASE_URL: "",
        ANTHROPIC_CUSTOM_HEADERS: "",
        ANTHROPIC_VERTEX_BASE_URL: "",
        CLAUDE_CODE_SKIP_VERTEX_AUTH: "",
        CLAUDE_CODE_USE_VERTEX: "1",
        ANTHROPIC_VERTEX_PROJECT_ID: settings.project,
        CLOUD_ML_REGION: settings.region,
        // The daemon's own per-model regions would come before the account's.
        ...Object.fromEntries(
          Object.keys({ ...process.env, ...providerEnv("claude") })
            .filter((key) => key.startsWith("VERTEX_REGION_CLAUDE_"))
            .map((key) => [key, ""]),
        ),
        GOOGLE_APPLICATION_CREDENTIALS: settings.credentialsPath,
      };
    default:
      throw new Error("This provider cannot use Vertex AI.");
  }
}

/** `gcloud ai endpoints list`, the fields used. */
const EndpointsSchema = z.array(
  z.object({
    displayName: z.string().optional(),
    name: z.string(),
    trafficSplit: z.record(z.string(), z.number()).default({}),
    deployedModels: z
      .array(z.object({ id: z.string(), displayName: z.string().optional(), model: z.string() }))
      .default([]),
  }),
);

/** The models deployed in a Vertex region with the share of their endpoint's traffic each gets, read with gcloud. */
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
  if (result.code !== 0)
    throw new Error("Check gcloud, the region and the account's permission to list Vertex AI endpoints.");
  return EndpointsSchema.parse(JSON.parse(result.stdout)).flatMap((endpoint) =>
    endpoint.deployedModels.map((model) => ({
      name: model.displayName || model.model,
      endpoint: endpoint.displayName || endpoint.name,
      traffic: endpoint.trafficSplit[model.id] ?? 0,
    })),
  );
}
