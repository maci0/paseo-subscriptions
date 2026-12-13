import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describeError, logLineText } from "./redact";

/** The file's text, or `undefined` when there is no file. */
export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Cheap identity of a file's last-seen version (mtime ns + size), or `null` when it cannot be stat'ed. */
export async function fileVersion(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.mtimeNs}:${info.size}`;
  } catch {
    return null;
  }
}

/** The file's JSON, or `undefined` when there is no file. */
export async function readJson(path: string): Promise<unknown | undefined> {
  const raw = await readText(path);
  return raw === undefined ? undefined : parseJson(raw, path);
}

/**
 * The file's JSON for snapshot recovery: `undefined` for a missing or unparseable file (the next
 * snapshot is tried). Any other read failure (permissions, a non-file in its place) is thrown:
 * a snapshot that could not be read is not a snapshot that was corrupt, and treating it as one
 * would silently step past the newest backup to an older one.
 */
export async function readRecoverableJson(path: string): Promise<unknown | undefined> {
  try {
    return await readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) return undefined;
    throw error;
  }
}

/**
 * The newest `<path>.before-*` copy `keepPreviousCopy` kept, parseable, or `undefined` when none
 * parses. A non-missing/non-parse read failure (permissions, a non-file in its place) throws, as
 * in `readRecoverableJson`: stepping past a copy that could not be read would silently restore
 * an older value.
 */
export async function readPreviousCopyJson(path: string): Promise<unknown | undefined> {
  const directory = dirname(path);
  const prefix = `${basename(path)}.before-`;
  const names = (await listDirectoryNames(directory))
    .filter((name) => name.startsWith(prefix))
    .sort()
    .reverse();
  for (const name of names) {
    const value = await readRecoverableJson(join(directory, name));
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * `readRequiredJson` with recovery: an unparseable file whose newest kept copy parses is
 * restored from it (and logged, file path only), as for readings and the ledger. Any other
 * failure is readRequiredJson's.
 */
export async function readRecoverableRequiredJson(path: string): Promise<unknown> {
  try {
    return await readRequiredJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
    const kept = await readPreviousCopyJson(path);
    if (kept === undefined) throw error;
    console.error(`[Paseo Subscriptions] ${logLineText(path)} was not valid JSON; restored from its newest kept copy`);
    return kept;
  }
}

export async function readRequiredJson(path: string): Promise<unknown> {
  return readJson(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${path} is missing`, { cause: error });
    throw new Error(`${path} couldn't be read`, { cause: error });
  });
}

export function parseJson(raw: string, path: string): unknown {
  try {
    // A UTF-8 BOM from Windows editors or other tools is not part of the JSON text.
    return JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw) as unknown;
  } catch {
    // The parser's message quotes the text around the mistake, and settings files hold keys and tokens.
    throw new Error(`${path} isn't valid JSON`);
  }
}

interface AtomicWriteOptions {
  mode?: number;
  durable?: boolean;
  createParent?: boolean;
}

export async function writeJsonAtomic(path: string, value: unknown, options?: AtomicWriteOptions): Promise<void> {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * A sibling temp file and rename prevent partial reads. Durable writes also sync the file before
 * rename and the directory after it, so a crash leaves the old or new file. Spare copies can skip
 * these flushes, which take milliseconds on macOS.
 */
export async function writeTextAtomic(
  path: string,
  text: string,
  { mode = 0o600, durable = true, createParent = true }: AtomicWriteOptions = {},
): Promise<void> {
  const directory = dirname(path);
  if (createParent) await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomBytes(6).toString("hex")}.tmp`);
  const file = await open(temporary, "wx", mode);
  try {
    try {
      // Explicit UTF-8: every text file this plugin writes is UTF-8, named at the boundary.
      await file.writeFile(text, "utf8");
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  if (durable) await syncDirectory(directory);
}

/** Makes a rename in `directory` durable. A failure is reported, not hidden: a rename that reached disk but cannot be made durable is exactly what a later crash can undo. */
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * The names in `directory`, or `[]` when there is no directory yet. Any other failure (permissions,
 * a non-directory in its place) is thrown to the caller: treating it as "no directory" would let a
 * registry, ledger or readings load answer as if there were no backup, and the next write would
 * overwrite the file it was meant to recover.
 */
export async function listDirectoryNames(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** How many before-copies of one file `keepPreviousCopy` retains (the newest ones). */
const PREVIOUS_COPIES_KEPT = 5;

/**
 * `at` as a filename stamp: ISO with `:`/`.` as `-` (`2026-10-28T09-15-02-123Z`), so a timestamp
 * sorts in directory order on every filesystem. One spelling for every snapshot/backup name.
 */
export function timestampStamp(at: Date): string {
  return at.toISOString().replace(/[:.]/g, "-");
}

/**
 * Deletes all but the newest `kept` of `names` (sorted ascending, newest last) in `directory`.
 * The overflow is a count, not `slice(0, -kept)`: that form deletes the wrong end on an
 * empty list or when `kept` is 0. A failed removal is swallowed: pruning is housekeeping
 * after the copy/snapshot it guards exists.
 */
export async function pruneToNewest(directory: string, names: readonly string[], kept: number): Promise<void> {
  const overflow = Math.max(0, names.length - kept);
  await Promise.all(
    names.slice(0, overflow).map((name) => rm(join(directory, name), { force: true }).catch(() => undefined)),
  );
}

/**
 * Copies `from` to `to` at mode 0600 from creation, so a secret copy is never readable by others,
 * not even briefly (`copyFile` would take the source's mode, which a hand-edited 0644 file widens).
 * The copy is created exclusively, so a name someone else planted is never written through.
 */
export async function copyFileSecret(from: string, to: string): Promise<void> {
  const source = await open(from, "r");
  try {
    if (!(await source.stat()).isFile()) throw new Error(`${from} isn't a file`);
    const dest = await open(to, "wx", 0o600);
    try {
      let position = 0;
      for (;;) {
        const chunk = Buffer.allocUnsafe(64 * 1024);
        const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
        if (!bytesRead) break;
        await dest.write(chunk.subarray(0, bytesRead));
        position += bytesRead;
      }
      await dest.sync();
    } catch (error) {
      await dest.close();
      await rm(to, { force: true }).catch(() => undefined);
      throw error;
    }
    await dest.close();
  } finally {
    await source.close();
  }
}

/**
 * Copies the file at `path` to `<path>.before-<time>` (0600) before its owner replaces it, so a bad
 * write never destroys the only copy of a secret. Best-effort at the call site: a failed copy must
 * not stop the write it guards.
 */
export async function keepPreviousCopy(
  path: string,
  // The persisted copy's stamp: the wall clock in production, a pinned instant in tests/replays.
  // The random tail still disambiguates two copies stamped in the same millisecond.
  now: () => number = () => Date.now(),
): Promise<void> {
  // The random tail: two copies in the same millisecond must not collide on the exclusive create.
  const copy = `${path}.before-${timestampStamp(new Date(now()))}-${randomBytes(4).toString("hex")}`;
  try {
    await copyFileSecret(path, copy);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // The copy above is what protects the write that follows; pruning the copies before it is
  // housekeeping. A failure there must not be read downstream as "the copy failed".
  const directory = dirname(path);
  await syncDirectory(directory).catch(() => undefined);
  // Pruning is housekeeping after the protecting copy exists; a failure here (a copy replaced
  // concurrently, say) must not be read downstream as "no copy was kept" and stop the write.
  const names = (await listDirectoryNames(directory).catch(() => [] as string[]))
    .filter((name) => name.startsWith(`${basename(path)}.before-`))
    .sort();
  await pruneToNewest(directory, names, PREVIOUS_COPIES_KEPT);
}

/**
 * Which timestamped snapshots to keep: last few writes, then last of each recent hour and day, to
 * undo a mistake noticed later. `stampAt` is where the timestamp starts in the name (prefix length).
 */
export function snapshotsToKeep(names: readonly string[], stampAt: number): Set<string> {
  const tiers = [
    { count: 5, bucket: (name: string) => name },
    { count: 12, bucket: (name: string) => name.slice(0, stampAt + 13) },
    { count: 7, bucket: (name: string) => name.slice(0, stampAt + 10) },
  ];
  const newestFirst = [...names].sort().reverse();
  const keep = new Set<string>();
  for (const { count, bucket } of tiers) {
    const buckets = new Set<string>();
    for (const name of newestFirst) {
      const key = bucket(name);
      if (buckets.has(key)) continue;
      if (buckets.size === count) break;
      buckets.add(key);
      keep.add(name);
    }
  }
  return keep;
}

/** Runs async sections one at a time, in call order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(section: () => Promise<T>): Promise<T> {
    const result = this.tail.then(section, section);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/** Serialize work per key, releasing the key when the last queued operation settles. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, section: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const run = previous.then(section, section).finally(() => {
      if (this.tails.get(key) === run) this.tails.delete(key);
    });
    this.tails.set(key, run);
    return run;
  }
}

/**
 * `keepPreviousCopy` for call sites whose next write destroys the only copy of a file nothing
 * rebuilds: failures are logged (message only, never file contents, personal data redacted)
 * and re-thrown, so the caller stops instead of replacing the file with no undo. Callers where
 * a lost copy is merely inconvenient keep using `keepPreviousCopy` with their own logging.
 */
export async function keepPreviousCopyLogged(path: string, now: () => number = () => Date.now()): Promise<void> {
  try {
    await keepPreviousCopy(path, now);
  } catch (error) {
    console.error(
      logLineText(
        `[Paseo Subscriptions] could not keep a copy of ${basename(path)} before replacing it: ${describeError(error)}`,
      ),
    );
    throw error;
  }
}
