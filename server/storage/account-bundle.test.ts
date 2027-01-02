import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { required } from "../../shared/required.test-support";
import { exportAccountBundle, extractAccountBundle, manifestName } from "./account-bundle";

const metadata = { id: "claude-test", label: "Test" };
let root: string;
let home: string;
let staged: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "subscriptions-bundle-"));
  home = join(root, "source");
  staged = join(root, "staged");
  await mkdir(join(home, "browser-profile", "Default", "Cache"), { recursive: true });
  await mkdir(staged, { mode: 0o700 });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("portable account bundle", () => {
  it("preserves cookies and CLI files with deterministic checksums and private modes", async () => {
    await writeFile(join(home, ".credentials.json"), "fake credential");
    await writeFile(join(home, "browser-profile", "Default", "Cookies"), "fake cookie");
    await writeFile(join(home, "browser-profile", "Default", "Cache", "cached"), "cache");
    await writeFile(join(home, "browser-profile", "Lock"), "lock");
    if (process.platform !== "win32") await symlink(staged, join(home, "outside"));
    const bundle = await exportAccountBundle(home, "claude", metadata);
    expect(await exportAccountBundle(home, "claude", metadata)).toEqual(bundle);
    expect(bundle[manifestName]).toEqual({
      schema: "hexu.subscriptions.bundle@3",
      family: "claude",
      account: metadata,
      files: [
        { path: ".credentials.json", size: 15, sha256: createHash("sha256").update("fake credential").digest("hex") },
        {
          path: "browser-profile/Default/Cookies",
          size: 11,
          sha256: createHash("sha256").update("fake cookie").digest("hex"),
        },
      ],
    });
    await extractAccountBundle(bundle, staged);
    const cookies = join(staged, "browser-profile", "Default", "Cookies");
    expect(await readFile(cookies, "utf8")).toBe("fake cookie");
    expect(await readFile(join(staged, ".credentials.json"), "utf8")).toBe("fake credential");
    if (process.platform !== "win32") {
      expect((await stat(cookies)).mode & 0o777).toBe(0o600);
      expect((await stat(join(staged, "browser-profile", "Default"))).mode & 0o777).toBe(0o700);
    }
  });

  it.each(["../escape", "/escape", "C:/escape", "child/../escape", "child\\escape"])(
    "rejects unsafe path %s",
    async (path) => {
      await writeFile(join(home, "state"), "data");
      const bundle = await exportAccountBundle(home, "claude", metadata);
      required(bundle[manifestName].files[0]).path = path;
      await expect(extractAccountBundle(bundle, staged)).rejects.toThrow("invalid relative path");
    },
  );

  it("rejects tampered contents", async () => {
    await writeFile(join(home, "state"), "data");
    const bundle = await exportAccountBundle(home, "claude", metadata);
    bundle.contents[0] = Buffer.from("evil").toString("base64");
    await expect(extractAccountBundle(bundle, staged)).rejects.toThrow("checksum mismatch");
  });
});
