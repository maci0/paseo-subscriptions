export function vertexClientEnv(
  provider: "opencode" | "pi",
  { credentialsPath, project, region }: { credentialsPath: string; project: string; region: string },
): Record<string, string> {
  const env = {
    GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
    GOOGLE_CLOUD_PROJECT: project,
    GOOGLE_CLOUD_LOCATION: region,
  };
  if (provider === "pi") return { ...env, GOOGLE_CLOUD_API_KEY: "" };
  return {
    ...env,
    GOOGLE_VERTEX_PROJECT: project,
    GOOGLE_VERTEX_LOCATION: region,
    VERTEX_LOCATION: region,
    GOOGLE_VERTEX_API_KEY: "",
  };
}
