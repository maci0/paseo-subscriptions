import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AZURE_FILE,
  BEDROCK_FILE,
  bedrockSettingsForHome,
  isAzureHome,
  isBedrockHome,
  syncAzureConfig,
} from "./account-files";
import { readAzureAccount, writeAzureAccount } from "../providers/azure";
import { readBedrockAccount } from "../providers/bedrock";
import { writeBedrockAccount } from "../providers/bedrock";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-account-files-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("account home kinds", () => {
  it("tells an Azure home from a plain one by its settings file", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    expect(isAzureHome(plain)).toBe(false);
    expect(isAzureHome(null)).toBe(false);
    await writeAzureAccount(plain, {
      endpoint: "https://example-resource.openai.azure.com/openai/v1",
      key: "own-key-0123456789",
      prices: {},
    });
    expect(isAzureHome(plain)).toBe(true);
  });

  it("tells a Bedrock home from a plain one by its settings file", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    expect(isBedrockHome(plain)).toBe(false);
    expect(isBedrockHome(undefined)).toBe(false);
    await writeBedrockAccount(plain, {
      region: "us-east-1",
      source: "host",
      profile: null,
      accessKeyId: null,
      secretAccessKey: null,
      sessionToken: null,
      models: { model: "", opus: "", sonnet: "", haiku: "" },
      prices: {},
    });
    expect(isBedrockHome(plain)).toBe(true);
    expect(BEDROCK_FILE).toBe("bedrock.json");
    expect(AZURE_FILE).toBe("azure.json");
  });

  it("makes a Bedrock home's settings agree with its account file, and leaves an unreadable one alone", async () => {
    const home = join(root, "bedrock");
    await mkdir(home);
    await writeBedrockAccount(home, {
      region: "eu-central-1",
      source: "keys",
      profile: null,
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-0123456789abcdef",
      sessionToken: null,
      models: { model: "m1", opus: "", sonnet: "", haiku: "" },
      prices: {},
    });
    const generated = { env: { ANTHROPIC_API_KEY: "main-key" } };
    const next = await bedrockSettingsForHome(home, generated);
    expect(next?.env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "eu-central-1",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_MODEL: "m1",
    });
    // The access key's secret never lands in settings.json.
    expect(JSON.stringify(next)).not.toContain("secret-0123456789abcdef");

    await writeFile(join(home, BEDROCK_FILE), "not json");
    expect(await bedrockSettingsForHome(home, generated)).toBeNull();
  });

  it("restores corrupt Azure/Bedrock account files from their kept copies", async () => {
    const home = join(root, "azure");
    await mkdir(home);
    await writeAzureAccount(home, {
      endpoint: "https://old.openai.azure.com/openai/v1",
      key: "old-key-0123456789",
      prices: {},
    });
    await writeAzureAccount(home, {
      endpoint: "https://example-resource.openai.azure.com/openai/v1",
      key: "own-key-0123456789",
      prices: {},
    });
    await writeFile(join(home, AZURE_FILE), "not json");
    await expect(readAzureAccount(home)).resolves.toMatchObject({ key: "old-key-0123456789" });

    const bedrockHome = join(root, "bedrock2");
    await mkdir(bedrockHome);
    const base = {
      region: "us-east-1",
      source: "host" as const,
      profile: null,
      accessKeyId: null,
      secretAccessKey: null,
      sessionToken: null,
      models: { model: "", opus: "", sonnet: "", haiku: "" },
      prices: {},
    };
    await writeBedrockAccount(bedrockHome, { ...base, region: "eu-central-1" });
    await writeBedrockAccount(bedrockHome, { ...base, region: "us-west-2" });
    await writeFile(join(bedrockHome, BEDROCK_FILE), "not json");
    await expect(readBedrockAccount(bedrockHome)).resolves.toMatchObject({ region: "eu-central-1" });
    await expect(bedrockSettingsForHome(bedrockHome, {})).resolves.toMatchObject({
      env: { AWS_REGION: "eu-central-1" },
    });
  });

  it("preserves the Azure configuration when shared Codex configuration is unreadable", async () => {
    const main = join(root, "codex");
    const home = join(root, "azure");
    const shared = join(main, "config.toml");
    const config = join(home, "config.toml");
    vi.stubEnv("CODEX_HOME", main);
    await mkdir(main);
    await writeFile(shared, 'model = "gpt-5"\n');
    await writeAzureAccount(home, {
      endpoint: "https://example-resource.openai.azure.com/openai/v1",
      key: "own-key-0123456789",
      prices: {},
    });
    await syncAzureConfig(home);
    const before = await readFile(config, "utf8");
    await rm(shared);
    await mkdir(shared);

    await expect(syncAzureConfig(home)).rejects.toThrow();
    expect(await readFile(config, "utf8")).toBe(before);
  });
});
