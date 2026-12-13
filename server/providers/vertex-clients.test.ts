import { describe, expect, it } from "vitest";
import { applyEnv } from "./adapter";
import { vertexClientEnv } from "./vertex-clients";

const settings = {
  credentialsPath: "/fake credentials/work.json",
  project: "demo-project",
  region: "global",
};

describe("vertexClientEnv", () => {
  it("overrides OpenCode's Vertex aliases and Express Mode API key", () => {
    const previous = {
      GOOGLE_APPLICATION_CREDENTIALS: "/fake credentials/other.json",
      GOOGLE_VERTEX_PROJECT: "other-project",
      GOOGLE_VERTEX_LOCATION: "europe-west4",
      VERTEX_LOCATION: "us-central1",
      GOOGLE_VERTEX_API_KEY: "fake-key",
    };
    expect(applyEnv(vertexClientEnv("opencode", settings), previous)).toEqual({
      GOOGLE_APPLICATION_CREDENTIALS: settings.credentialsPath,
      GOOGLE_CLOUD_PROJECT: settings.project,
      GOOGLE_CLOUD_LOCATION: settings.region,
      GOOGLE_VERTEX_PROJECT: settings.project,
      GOOGLE_VERTEX_LOCATION: settings.region,
      VERTEX_LOCATION: settings.region,
      GOOGLE_VERTEX_API_KEY: "",
    });
  });

  it("overrides Pi's Vertex credentials without changing its agent home", () => {
    const previous = {
      GOOGLE_APPLICATION_CREDENTIALS: "/fake credentials/other.json",
      GOOGLE_CLOUD_API_KEY: "fake-key",
      PI_CODING_AGENT_DIR: "/fake pi home",
    };
    expect(applyEnv(vertexClientEnv("pi", settings), previous)).toEqual({
      GOOGLE_APPLICATION_CREDENTIALS: settings.credentialsPath,
      GOOGLE_CLOUD_PROJECT: settings.project,
      GOOGLE_CLOUD_LOCATION: settings.region,
      GOOGLE_CLOUD_API_KEY: "",
      PI_CODING_AGENT_DIR: previous.PI_CODING_AGENT_DIR,
    });
  });
});
