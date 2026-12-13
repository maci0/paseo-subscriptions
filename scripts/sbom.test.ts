import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);

function run(generator: string, sourceDateEpoch?: string): Promise<string> {
  const env = { ...process.env };
  delete env.SOURCE_DATE_EPOCH;
  if (sourceDateEpoch !== undefined) env.SOURCE_DATE_EPOCH = sourceDateEpoch;
  return execFileAsync("bun", [generator], { encoding: "utf8", env }).then(({ stdout }) => stdout);
}

interface SbomComponent {
  name: string;
  version: string;
  licenses?: { expression: string }[];
  hashes?: { alg: string; content: string }[];
}
interface Sbom {
  bomFormat: string;
  specVersion: string;
  serialNumber: string;
  components: SbomComponent[];
  dependencies: { ref: string; dependsOn: string[] }[];
}

it("emits one component per lockfile identity", async () => {
  const bom = JSON.parse(await run(new URL("./sbom.mjs", import.meta.url).pathname)) as Sbom;
  expect(bom.bomFormat).toBe("CycloneDX");
  expect(bom.specVersion).toBe("1.5");
  const purls = bom.components.map((c) => `${c.name}@${c.version}`);
  expect(new Set(purls).size).toBe(purls.length);
  const deps = bom.dependencies[0]?.dependsOn ?? [];
  expect(deps.length).toBe(bom.components.length);
  expect(new Set(deps).size).toBe(deps.length);
});

it("pins a sha512 hash for every component and a license for installed ones", async () => {
  const bom = JSON.parse(await run(new URL("./sbom.mjs", import.meta.url).pathname)) as Sbom;
  for (const c of bom.components) {
    expect(c.hashes?.[0]?.alg, `${c.name}@${c.version}`).toBe("SHA-512");
    // A truncated/empty integrity would pass a length>0 check yet verify nothing.
    expect(c.hashes?.[0]?.content, `${c.name}@${c.version} sha512`).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(c.hashes?.[0]?.content ?? "", "base64").length, `${c.name}@${c.version} sha512 bytes`).toBe(64);
  }
  const nested = bom.components.find((c) => c.name === "semver" && c.version === "6.3.2");
  expect(nested?.licenses?.[0]?.expression).toBe("ISC");
  const plugin = bom.components.find((c) => c.name === "@getpaseo/plugin");
  expect(plugin?.licenses?.[0]?.expression).toBe("Apache-2.0");
});

it("is deterministic, with and without SOURCE_DATE_EPOCH", async () => {
  const gen = new URL("./sbom.mjs", import.meta.url).pathname;
  const a = JSON.parse(await run(gen)) as Sbom;
  const b = JSON.parse(await run(gen)) as Sbom;
  expect(a.serialNumber).toBe(b.serialNumber);
  expect(a.components).toEqual(b.components);
  const c = JSON.parse(await run(gen, "0")) as Sbom;
  const d = JSON.parse(await run(gen, "0")) as Sbom;
  expect(c.serialNumber).toBe(d.serialNumber);
  expect(c.serialNumber).not.toBe(a.serialNumber);
});
