import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyedMutex, Mutex, keepPreviousCopy, parseJson, writeJsonAtomic } from "./json-file";

/*
 * Concurrency primitives every registry/ledger write serializes on, plus the secret-file
 * guarantees they underpin: ordered execution, rejection isolation, per-key parallelism,
 * and the before-copy that keeps a failed write from destroying the only copy of a secret.
 * `Mutex`/`KeyedMutex` had no direct tests: a broken queue (lost update, deadlock after a
 * rejection, leaked key) would only surface as corrupt state.json under load.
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
    // The next caller still runs (and its rejection does not poison later callers).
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

  it("is a no-op for a missing file", async () => {
    await expect(keepPreviousCopy(join(root, "missing.json"))).resolves.toBeUndefined();
    expect(await readdir(root)).toEqual([]);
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
