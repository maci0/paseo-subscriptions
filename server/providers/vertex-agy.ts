export function vertexAntigravityEnv(
  home: string,
  settings: { credentialsPath: string; project: string; region: string },
): Record<string, string> {
  return {
    HOME: home,
    SSH_CONNECTION: "paseo",
    GEMINI_API_KEY: "",
    GOOGLE_API_KEY: "",
    AGY_ADC_AUTH: "true",
    GOOGLE_APPLICATION_CREDENTIALS: settings.credentialsPath,
    // ACP uses the project, while CLI ADC uses the quota project.
    GOOGLE_CLOUD_PROJECT: settings.project,
    GOOGLE_CLOUD_QUOTA_PROJECT: settings.project,
    GOOGLE_CLOUD_LOCATION: settings.region,
  };
}
