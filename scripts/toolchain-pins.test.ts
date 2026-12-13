import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

/**
 * One version, five pin files. `.bun-version`/`.nvmrc` drive the CI setup
 * actions, `.tool-versions` drives asdf/mise, and `packageManager`/`engines`
 * in package.json drive Corepack and `bun install`'s own check. Nothing
 * compared them before, so editing one pin silently drifted the others and
 * local (`nvm use`) vs CI (setup-node from `.nvmrc`) builds ran different
 * toolchains. This test makes drift a red test instead of a silent split.
 */

const ROOT = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const trim = (rel: string) => read(rel).trim();

it("pins one Bun and one Node version in every pin file", () => {
  const bunVersion = trim(".bun-version");
  const nodeVersion = trim(".nvmrc");
  expect(bunVersion).toMatch(/^\d+\.\d+\.\d+$/);
  expect(nodeVersion).toMatch(/^\d+\.\d+\.\d+$/);

  const toolVersions = trim(".tool-versions")
    .split("\n")
    .map((l) => l.trim());
  expect(toolVersions).toContain(`bun ${bunVersion}`);
  expect(toolVersions).toContain(`nodejs ${nodeVersion}`);

  const pkg = JSON.parse(read("package.json")) as {
    packageManager?: string;
    engines?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  expect(pkg.packageManager).toBe(`bun@${bunVersion}`);
  expect(pkg.engines?.bun).toBe(bunVersion);
  expect(pkg.engines?.node).toBe(nodeVersion);
  expect(pkg.devDependencies?.["@types/node"]).toBe(nodeVersion);

  const ci = read(".github/workflows/ci.yml");
  expect(ci).toContain("bun-version-file: .bun-version");
  expect(ci).toContain("node-version-file: .nvmrc");

  // AGENTS.md states the versions to every agent session; pin its copy too,
  // or the most-read copy is the one that drifts.
  const agents = read("AGENTS.md");
  expect(agents).toContain(`Bun ${bunVersion}`);
  expect(agents).toContain(`Node ${nodeVersion}`);
});
