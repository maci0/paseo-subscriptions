import { expect, it } from "vitest";
import { vertexAntigravityEnv } from "./vertex-agy";

it("launches Antigravity with isolated ADC and clears inherited keys, endpoints and gateways", () => {
  expect(
    vertexAntigravityEnv("/account/home", {
      credentialsPath: "/credentials/service account.json",
      project: "example-project",
      region: "global",
    }),
  ).toEqual({
    HOME: "/account/home",
    SSH_CONNECTION: "paseo",
    GEMINI_API_KEY: "",
    GOOGLE_GEMINI_BASE_URL: "",
    GOOGLE_API_KEY: "",
    AGY_LLM_GATEWAY_URL: "",
    AGY_LLM_GATEWAY_API_KEY: "",
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "",
    AGY_LLM_GATEWAY_MODELS: "",
    AGY_LLM_GATEWAY_HEADERS: "",
    AGY_ADC_AUTH: "true",
    GOOGLE_APPLICATION_CREDENTIALS: "/credentials/service account.json",
    GOOGLE_CLOUD_PROJECT: "example-project",
    GOOGLE_CLOUD_QUOTA_PROJECT: "example-project",
    GOOGLE_CLOUD_LOCATION: "global",
  });
});
