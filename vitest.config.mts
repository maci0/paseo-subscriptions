import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./vitest.global-setup.ts"],
    env: { TZ: "UTC", LC_ALL: "C.UTF-8" },
  },
});
