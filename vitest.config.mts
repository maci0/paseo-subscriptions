import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Disposable daemon installs can contain complete copies of this suite.
    exclude: [...configDefaults.exclude, ".scratch/**", ".context/**"],
    globalSetup: ["./vitest.global-setup.ts"],
    env: { TZ: "UTC", LC_ALL: "C.UTF-8" },
  },
});
