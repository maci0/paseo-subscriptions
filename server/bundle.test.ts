import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { required } from "../shared/required.test-support";

it("loads the server in Paseo's CommonJS runtime without an ESM module URL", async () => {
  const result = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: ["../index.server.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    external: ["@getpaseo/plugin", "zod"],
    write: false,
    logLevel: "silent",
  });
  const load = compileFunction(required(result.outputFiles[0]).text, ["module", "exports", "require"]);
  const entry = { exports: {} };
  load(entry, entry.exports, createRequire(import.meta.url));
  expect(entry.exports).toMatchObject({ default: expect.any(Function) });
});
