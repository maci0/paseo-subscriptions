import { type FileHandle, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KeyedMutex,
  keepPreviousCopy,
  keepPreviousCopyLogged,
  Mutex,
  parseJson,
  readJsonOrKeptCopy,
  readPreviousCopyJson,
  snapshotsToKeep,
  writeJsonAtomic,
} from "./json-file";

/*
 * The queues every registry and ledger write goes through, and the writes to files with secrets:
 * calls run in order, one that rejects doesn't block the next, different keys run in parallel, and
 * a copy is kept before a write so a failed one can't destroy the only copy of a secret. A broken
 * queue (a lost update, a deadlock after a rejection, a leaked key) would otherwise show only as a
 * corrupt state.json under load.
 */

function gate(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  return { promise: new Promise<void>((resolve) => (release = resolve)), release };
}

describe("Mutex", () => {
  it("runs sections one at a time, in call order", async () => {
    const mutex = new Mutex();
    const order: string[] = [];
    const first = gate();
    const run = (label: string, wait: Promise<void>) =>
      mutex.run(async () => {
        order.push(`${label}-start`);
        await wait;
        order.push(`${label}-end`);
      });
    const a = run("a", first.promise);
    const b = run("b", Promise.resolve());
    const c = run("c", Promise.resolve());
    await Promise.resolve();
    // b and c must not start while a holds the lock, however ready they are.
    expect(order).toEqual(["a-start"]);
    first.release();
    await Promise.all([a, b, c]);
    expect(order).toEqual(["a-start", "a-end", "b-start", "b-end", "c-start", "c-end"]);
  });

  it("a rejected section rejects its caller but not the queue", async () => {
    const mutex = new Mutex();
    const boom = new Error("boom");
    await expect(
      mutex.run(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    // The next caller still runs (and its rejection does not break later callers).
    await expect(mutex.run(async () => "ok")).resolves.toBe("ok");
    await expect(
      mutex.run(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    await expect(mutex.run(async () => 42)).resolves.toBe(42);
  });

  it("returns each section's value", async () => {
    const mutex = new Mutex();
    await expect(mutex.run(async () => 1)).resolves.toBe(1);
    await expect(mutex.run(async () => 2)).resolves.toBe(2);
  });
});

describe("KeyedMutex", () => {
  it("serializes same-key work but runs different keys in parallel", async () => {
    const locks = new KeyedMutex();
    const order: string[] = [];
    const first = gate();
    const a1 = locks.run("a", async () => {
      order.push("a1-start");
      await first.promise;
      order.push("a1-end");
    });
    const a2 = locks.run("a", async () => {
      order.push("a2");
    });
    const b1 = locks.run("b", async () => {
      order.push("b1");
    });
    await b1;
    // b finished while a1 still holds key a; a2 is still queued behind a1.
    expect(order).toEqual(["a1-start", "b1"]);
    first.release();
    await Promise.all([a1, a2]);
    expect(order).toEqual(["a1-start", "b1", "a1-end", "a2"]);
  });

  it("a rejected section releases its key for the next caller", async () => {
    const locks = new KeyedMutex();
    await expect(
      locks.run("k", async () => {
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");
    await expect(locks.run("k", async () => "recovered")).resolves.toBe("recovered");
    // A queued caller behind a rejection still runs.
    const order: string[] = [];
    const failing = locks.run("k", async () => {
      order.push("fail");
      throw new Error("nope");
    });
    const queued = locks.run("k", async () => {
      order.push("after");
    });
    await expect(failing).rejects.toThrow("nope");
    await queued;
    expect(order).toEqual(["fail", "after"]);
  });

  it("releases the key when the last queued operation settles, so it can be reused", async () => {
    const locks = new KeyedMutex();
    for (let i = 0; i < 3; i++) {
      await expect(locks.run("k", async () => i)).resolves.toBe(i);
    }
  });
});

describe("writeJsonAtomic", () => {
  it("saves on Windows, which refuses to flush a directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-windows-"));
    const handle = await open(root, "r");
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    const refusing = vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
      if ((await this.stat()).isDirectory())
        throw Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
      return sync.call(this);
    });
    const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    try {
      const path = join(root, "state.json");
      await expect(writeJsonAtomic(path, { saved: 1 })).rejects.toThrow("EPERM");
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      await writeJsonAtomic(path, { saved: 2 });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ saved: 2 });
    } finally {
      Object.defineProperty(process, "platform", platform);
      refusing.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("keepPreviousCopy", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "zerosub-jsonfile-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("copies the current file (0600) before it is replaced, and keeps only the newest copies", async () => {
    const path = join(root, "azure.json");
    await writeJsonAtomic(path, { key: "one" });
    await keepPreviousCopy(path);
    let names = (await readdir(root)).filter((name) => name.startsWith("azure.json.before-"));
    expect(names).toHaveLength(1);
    expect(JSON.parse(await readFile(join(root, names[0] as string), "utf8"))).toEqual({ key: "one" });
    expect((await stat(join(root, names[0] as string))).mode & 0o777).toBe(0o600);

    // Seven more copies: only the newest five survive (PREVIOUS_COPIES_KEPT).
    for (let version = 2; version <= 8; version++) {
      await writeJsonAtomic(path, { key: `v${version}` });
      await keepPreviousCopy(path);
    }
    names = (await readdir(root)).filter((name) => name.startsWith("azure.json.before-")).sort();
    expect(names).toHaveLength(5);
    // The original is the oldest and was pruned; the newest copy holds the latest content.
    const newest = JSON.parse(await readFile(join(root, names.at(-1) as string), "utf8"));
    expect(newest).toEqual({ key: "v8" });
  });

  it("copies a file larger than one read whole", async () => {
    const path = join(root, "large.json");
    const text = JSON.stringify("x".repeat(300_000));
    await writeFile(path, text);
    await keepPreviousCopy(path);
    const [copy] = (await readdir(root)).filter((name) => name.startsWith("large.json.before-"));
    expect(await readFile(join(root, copy as string), "utf8")).toBe(text);
  });

  it("keeps the copy owner-only even when the source was left world-readable", async () => {
    const path = join(root, "azure.json");
    await writeFile(path, JSON.stringify({ key: "one" }), { mode: 0o644 });
    await keepPreviousCopy(path);
    const names = (await readdir(root)).filter((name) => name.startsWith("azure.json.before-"));
    expect(names).toHaveLength(1);
    expect((await stat(join(root, names[0] as string))).mode & 0o777).toBe(0o600);
  });

  it("stamps the kept copy from the caller clock, so a replay names it identically", async () => {
    const path = join(root, "azure.json");
    await writeFile(path, JSON.stringify({ key: "one" }), { mode: 0o600 });
    const pinned = Date.parse("2026-10-28T12:00:00.000Z");
    await keepPreviousCopy(path, () => pinned);
    const names = (await readdir(root)).filter((name) => name.startsWith("azure.json.before-"));
    expect(names).toHaveLength(1);
    expect(names[0]?.startsWith(`azure.json.before-${new Date(pinned).toISOString().replace(/[:.]/g, "-")}-`)).toBe(
      true,
    );
  });

  it("is a no-op for a missing file", async () => {
    await expect(keepPreviousCopy(join(root, "missing.json"))).resolves.toBeUndefined();
    expect(await readdir(root)).toEqual([]);
  });

  it("restores an unparseable file from its newest kept copy, and reads a valid file itself", async () => {
    const path = join(root, "azure.json");
    await writeJsonAtomic(path, { key: "one" });
    await keepPreviousCopy(path);
    await writeJsonAtomic(path, { key: "two" });
    expect(await readJsonOrKeptCopy(path)).toEqual({ key: "two" });
    await writeFile(path, "{ not json");
    expect(await readPreviousCopyJson(path)).toEqual({ key: "one" });
    await expect(readJsonOrKeptCopy(path)).resolves.toEqual({ key: "one" });
    // No kept copy: the parse failure is thrown, not a silent empty value.
    const bare = join(root, "bare.json");
    await writeFile(bare, "{ not json");
    await expect(readJsonOrKeptCopy(bare)).rejects.toThrow("isn't valid JSON");
    await expect(readPreviousCopyJson(bare)).resolves.toBeUndefined();
  });

  it("reads its own copies before one named by hand, and neither counts nor removes that one", async () => {
    const path = join(root, "azure.json");
    const byHand = ["azure.json.before-upgrade", ...[1, 2, 3, 4, 5].map((n) => `azure.json.before-mine${n}`)];
    for (const name of byHand) await writeFile(join(root, name), JSON.stringify({ key: "by hand" }));
    await writeFile(path, "{ not json");
    expect(await readJsonOrKeptCopy(path)).toEqual({ key: "by hand" });
    await writeJsonAtomic(path, { key: "one" });
    await keepPreviousCopy(path);
    await writeFile(path, "{ not json");
    expect(await readJsonOrKeptCopy(path)).toEqual({ key: "one" });
    expect(await readdir(root)).toEqual(expect.arrayContaining(byHand));
  });

  it("logs and rethrows when the guarded copy cannot be made, so the guarded write stops", async () => {
    // A directory in the file's place cannot be copied: replacing it with no kept copy would
    // destroy its only contents, so the caller must see the failure.
    const blocked = join(root, "blocked.json");
    await mkdir(blocked);
    const errors: unknown[] = [];
    const restore = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      await expect(keepPreviousCopyLogged(blocked)).rejects.toThrow();
    } finally {
      console.error = restore;
    }
    expect(String((errors[0] as unknown[])?.[0])).toContain("could not keep a copy of blocked.json");
  });
});

describe("snapshotsToKeep", () => {
  it("keeps the last five writes, then the last of each hour and day", () => {
    const names = [
      "2026-10-03T10-50",
      "2026-10-03T10-40",
      "2026-10-03T10-30",
      "2026-10-03T10-20",
      "2026-10-03T10-10",
      "2026-10-03T10-00",
      "2026-10-03T09-50",
      "2026-10-03T08-00",
      "2026-10-02T23-00",
      "2026-10-02T05-00",
      "2026-10-01T12-00",
    ].map((at) => `api-usage-${at}-00-000Z.json`);
    const keep = snapshotsToKeep(names, "api-usage-".length);
    expect(names.filter((name) => !keep.has(name))).toEqual(["api-usage-2026-10-03T10-00-00-000Z.json"]);
  });

  it("keeps each tier when writes fill them all", () => {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const names = Array.from(
      { length: 2_000 },
      (_, index) => `usage-${new Date(start + index * 10 * 60_000).toISOString().replace(/[:.]/g, "-")}.json`,
    );
    const keep = snapshotsToKeep(names, "usage-".length);
    // 2,000 writes ten minutes apart: the tiers overlap on the newest writes (the last-5 are
    // also the last of their hours, the newest day's last is overall newest), so 24 tier slots
    // hold 21 files. Shrink any tier and the count drops; grow one and it rises.
    expect(keep.size).toBe(21);
    expect(keep.has(names.at(-1) as string)).toBe(true);
    expect(keep.has(names[0] as string)).toBe(false);
  });
});

describe("parseJson", () => {
  it("strips a UTF-8 BOM and parses", () => {
    expect(parseJson('\uFEFF{"a":1}', "/x/settings.json")).toEqual({ a: 1 });
  });

  it("never quotes file contents in its error (settings hold keys)", () => {
    expect(() => parseJson('{"key":"super-secret-value",}', "/x/settings.json")).toThrow(
      "/x/settings.json isn't valid JSON",
    );
    try {
      parseJson('{"key":"super-secret-value",}', "/x/settings.json");
    } catch (error) {
      expect((error as Error).message).not.toContain("super-secret-value");
    }
  });
});
