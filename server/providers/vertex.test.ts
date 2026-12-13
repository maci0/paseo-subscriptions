import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../runtime/run-command";
import { homesDir } from "../storage/paths";
import { checkVertexFile } from "./vertex";

vi.mock("../runtime/run-command");

let root: string;
const key = JSON.stringify({
  type: "service_account",
  project_id: "work-project",
  client_email: "fixture@work-project.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----fake-fixture",
  token_uri: "https://oauth2.googleapis.com/token",
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paseo-vertex-test-"));
  vi.stubEnv("PASEO_HOME", root);
  vi.mocked(run).mockReset().mockResolvedValue({ code: 0, stdout: "fake-token", stderr: "", timedOut: false });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("refuses keys in managed homes, including paths through symlinked parents", async () => {
  const home = join(homesDir(), "claude-fixture");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "key.json"), key);
  await symlink(home, join(root, "alias"), "junction");
  await expect(checkVertexFile(join(home, "key.json"))).rejects.toThrow("outside managed account folders");
  await expect(checkVertexFile(join(root, "alias", "key.json"))).rejects.toThrow("outside managed account folders");
  expect(run).not.toHaveBeenCalled();
});

it("verifies the selected key with gcloud credential and endpoint overrides removed", async () => {
  const path = join(root, "key.json");
  await writeFile(path, key);
  vi.stubEnv("CLOUDSDK_AUTH_ACCESS_TOKEN", "old-token");
  vi.stubEnv("CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT", "other-account");
  vi.stubEnv("CLOUDSDK_API_ENDPOINT_OVERRIDES_AIPLATFORM", "https://example.invalid/");
  vi.stubEnv("CLOUDSDK_PROXY_ADDRESS", "proxy.example.invalid");

  await expect(checkVertexFile(path)).resolves.toMatchObject({ project: "work-project" });
  const env = vi.mocked(run).mock.lastCall?.[2]?.env;
  expect(env).toMatchObject({
    CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: expect.stringMatching(/key\.json$/),
    CLOUDSDK_PROXY_ADDRESS: "proxy.example.invalid",
  });
  expect(env).not.toHaveProperty("CLOUDSDK_AUTH_ACCESS_TOKEN");
  expect(env).not.toHaveProperty("CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT");
  expect(env).not.toHaveProperty("CLOUDSDK_API_ENDPOINT_OVERRIDES_AIPLATFORM");
});
