import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FamilySchema } from "../../shared/model";

const cache = new Set([
  "cache",
  "code cache",
  "gpucache",
  "shadercache",
  "grshadercache",
  "dawncache",
  "crashpad",
  "singletonlock",
  "singletoncookie",
  "singletonsocket",
  "lock",
  ".parentlock",
  "extensions",
  "extensions.json",
  "user.js",
]);
const maxBytes = 32 * 1024 * 1024;
const maxFiles = 4096;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export const manifestName = "bundle-manifest.json";
const fileSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  size: z.number().int().min(0).max(maxBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const manifestSchema = z.strictObject({
  schema: z.literal("hexu.subscriptions.bundle@3"),
  family: FamilySchema,
  account: z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,127}$/),
    label: z.string().max(256),
  }),
  files: z.array(fileSchema).max(maxFiles),
});
export const AccountBundleSchema = z.strictObject({
  [manifestName]: manifestSchema,
  contents: z.array(z.string().max(Math.ceil(maxBytes / 3) * 4)).max(maxFiles),
});
type Bundle = z.infer<typeof AccountBundleSchema>;
type Manifest = z.infer<typeof manifestSchema>;

function parts(path: string): string[] {
  const segments = path.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      /[<>:"|?*\\]/.test(segment) ||
      [...segment].some((character) => character.charCodeAt(0) < 32) ||
      /[. ]$/.test(segment) ||
      /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment)
    )
      throw new Error("Bundle contains an invalid relative path.");
  }
  return segments;
}

function excluded(path: string[]): boolean {
  return path[0] === "browser-profile" && path.some((part) => cache.has(part.toLowerCase()));
}

export async function exportAccountBundle(
  home: string,
  family: Manifest["family"],
  account: Manifest["account"],
  extraFiles: ReadonlyMap<string, Buffer> = new Map(),
): Promise<Bundle> {
  if (!(await lstat(home)).isDirectory()) throw new Error("Account home must be a directory.");
  const files: Manifest["files"] = [];
  const contents: string[] = [];
  let bytes = 0;
  function append(path: string, data: Buffer) {
    bytes += data.length;
    if (bytes > maxBytes || files.length >= maxFiles) throw new Error("Account bundle exceeds its size limit.");
    files.push({ path, size: data.length, sha256: sha256(data) });
    contents.push(data.toString("base64"));
  }
  async function walk(dir: string, prefix: string[]) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const segments = [...prefix, entry.name];
      if (excluded(segments) || entry.isSymbolicLink()) continue;
      const path = segments.join("/");
      parts(path);
      if (extraFiles.has(path)) continue;
      const source = join(dir, entry.name);
      if (entry.isDirectory()) await walk(source, segments);
      if (!entry.isFile()) continue;
      const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const { size } = await file.stat();
        if (size + bytes > maxBytes) throw new Error("Account bundle exceeds its size limit.");
        const data = Buffer.alloc(size);
        const result = await file.read(data, 0, size, 0);
        if (result.bytesRead !== size || (await file.stat()).size !== size)
          throw new Error("Account data changed during export. Close the browser and try again.");
        append(path, data);
      } finally {
        await file.close();
      }
    }
  }
  await walk(home, []);
  for (const [path, data] of [...extraFiles].sort(([a], [b]) => (a < b ? -1 : 1))) {
    parts(path);
    append(path, data);
  }
  return AccountBundleSchema.parse({
    [manifestName]: { schema: "hexu.subscriptions.bundle@3", family, account, files },
    contents,
  });
}

/** Destination is a new private staging directory owned by the caller. */
export async function extractAccountBundle(bundle: Bundle, destination: string): Promise<Manifest> {
  const manifest = bundle[manifestName];
  if (manifest.files.length !== bundle.contents.length) throw new Error("Invalid bundle contents.");
  const seen = new Set<string>();
  let bytes = 0;
  for (const [index, file] of manifest.files.entries()) {
    const segments = parts(file.path);
    const key = file.path.normalize("NFC").toLowerCase();
    if (seen.has(key) || excluded(segments)) throw new Error("Invalid bundle file.");
    seen.add(key);
    const content = bundle.contents[index];
    bytes += file.size;
    if (bytes > maxBytes || content === undefined || content.length !== Math.ceil(file.size / 3) * 4)
      throw new Error("Invalid bundle size.");
    const data = Buffer.from(content, "base64");
    if (data.length !== file.size || data.toString("base64") !== content || sha256(data) !== file.sha256)
      throw new Error("Bundle checksum mismatch.");
    const target = join(destination, ...segments);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, data, { flag: "wx", mode: 0o600 });
  }
  return manifest;
}
