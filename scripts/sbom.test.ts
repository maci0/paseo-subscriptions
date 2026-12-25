import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  purl: string;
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
  const bom = JSON.parse(await run(fileURLToPath(new URL("./sbom.mjs", import.meta.url)))) as Sbom;
  expect(bom.bomFormat).toBe("CycloneDX");
  expect(bom.specVersion).toBe("1.5");
  const purls = bom.components.map((c) => `${c.name}@${c.version}`);
  expect(new Set(purls).size).toBe(purls.length);
});

it("names scoped packages by canonical package URL", async () => {
  const bom = JSON.parse(await run(fileURLToPath(new URL("./sbom.mjs", import.meta.url)))) as Sbom;
  expect(bom.components.find((c) => c.name === "@getpaseo/plugin")?.purl).toMatch(
    /^pkg:npm\/%40getpaseo\/plugin@\d+\.\d+\.\d+$/,
  );
});

it("lists each package's own dependencies, resolved to the copy it gets", async () => {
  const bom = JSON.parse(await run(fileURLToPath(new URL("./sbom.mjs", import.meta.url)))) as Sbom;
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const names = (purls: string[] = []) => purls.map((purl) => purl.replace(/^pkg:npm\/(.+)@[^@]+$/, "$1")).sort();
  const direct = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const [root] = bom.dependencies;
  expect(root?.ref).toBe(`pkg:npm/${manifest.name}@${manifest.version}`);
  expect(names(root?.dependsOn)).toEqual(direct.map((name) => name.replace("@", "%40")).sort());

  const refs = new Map(bom.dependencies.map(({ ref, dependsOn }) => [ref, dependsOn]));
  const purls = new Set(bom.components.map((c) => c.purl));
  expect(refs.size).toBe(bom.dependencies.length);
  expect(new Set(refs.keys())).toEqual(new Set([root?.ref, ...purls]));
  expect([...refs.values()].flat().filter((purl) => !purls.has(purl))).toEqual([]);
  // Everything in the lockfile is reached from the root.
  const reached = new Set<string>();
  const queue = [root?.ref ?? ""];
  for (let ref = queue.pop(); ref !== undefined; ref = queue.pop()) {
    if (reached.has(ref)) continue;
    reached.add(ref);
    queue.push(...(refs.get(ref) ?? []));
  }
  expect([...purls].filter((purl) => !reached.has(purl))).toEqual([]);
});

it("pins a sha512 hash for every component and a license for installed ones", async () => {
  const bom = JSON.parse(await run(fileURLToPath(new URL("./sbom.mjs", import.meta.url)))) as Sbom;
  for (const c of bom.components) {
    expect(c.hashes?.[0]?.alg, `${c.name}@${c.version}`).toBe("SHA-512");
    // CycloneDX accepts only hex, where the lockfile has base64.
    expect(c.hashes?.[0]?.content, `${c.name}@${c.version} sha512`).toMatch(/^[0-9a-f]{128}$/);
    // Licenses must not depend on host OS: darwin/win32-only optionals pinned by name.
    expect(c.licenses?.[0]?.expression, `${c.name}@${c.version} license`).toBeTruthy();
  }
  const nested = bom.components.find((c) => c.name === "semver" && c.version === "6.3.2");
  expect(nested?.licenses?.[0]?.expression).toBe("ISC");
  const plugin = bom.components.find((c) => c.name === "@getpaseo/plugin");
  expect(plugin?.licenses?.[0]?.expression).toBe("Apache-2.0");
  const fsevents = bom.components.find((c) => c.name === "fsevents");
  expect(fsevents?.licenses?.[0]?.expression).toBe("MIT");
  // Duplicate names at different versions keep their own license: keying by
  // name alone mislabeled the nested minimatch 3 copy with the top-level
  // minimatch 11 license (BlueOak-1.0.0 instead of ISC).
  expect(bom.components.find((c) => c.name === "minimatch" && c.version === "11.0.13")?.licenses?.[0]?.expression).toBe(
    "BlueOak-1.0.0",
  );
  expect(bom.components.find((c) => c.name === "minimatch" && c.version === "3.1.5")?.licenses?.[0]?.expression).toBe(
    "ISC",
  );
});

it("is deterministic, with and without SOURCE_DATE_EPOCH", async () => {
  const gen = fileURLToPath(new URL("./sbom.mjs", import.meta.url));
  const a = JSON.parse(await run(gen)) as Sbom;
  const b = JSON.parse(await run(gen)) as Sbom;
  expect(a.serialNumber).toBe(b.serialNumber);
  expect(a.components).toEqual(b.components);
  const c = JSON.parse(await run(gen, "0")) as Sbom;
  const d = JSON.parse(await run(gen, "0")) as Sbom;
  expect(c.serialNumber).toBe(d.serialNumber);
  expect(c.serialNumber).not.toBe(a.serialNumber);
});

it("fails before install instead of emitting an SBOM without licenses", async () => {
  const bare = await mkdtemp(join(tmpdir(), "sbom-bare-"));
  try {
    await mkdir(join(bare, "scripts"));
    for (const script of ["sbom.mjs", "cli.mjs"])
      await cp(fileURLToPath(new URL(`./${script}`, import.meta.url)), join(bare, "scripts", script));
    await cp(fileURLToPath(new URL("../package.json", import.meta.url)), join(bare, "package.json"));
    await cp(fileURLToPath(new URL("../bun.lock", import.meta.url)), join(bare, "bun.lock"));
    await expect(execFileAsync("bun", [join(bare, "scripts", "sbom.mjs")])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("node_modules missing"),
    });
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
});

it("fails fast on a non-decimal or negative SOURCE_DATE_EPOCH instead of silently dropping it", async () => {
  const gen = fileURLToPath(new URL("./sbom.mjs", import.meta.url));
  await expect(run(gen, "-5")).rejects.toThrow();
  await expect(run(gen, "0x10")).rejects.toThrow();
  await expect(run(gen, "12x")).rejects.toThrow();
  // Blank still means unset (documented), not an error.
  const blank = JSON.parse(await run(gen, "  ")) as Sbom;
  const unset = JSON.parse(await run(gen)) as Sbom;
  expect(blank.serialNumber).toBe(unset.serialNumber);
});
