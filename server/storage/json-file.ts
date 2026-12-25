import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { shownPath } from "./paths";
import { describeError } from "./redact";

/** The file's text, or `undefined` when there is no file. */
export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Cheap file version that changes on replacement or edit, or `null` when stat fails. */
export async function fileVersion(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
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

/** Whether `name` is a copy of the file at `path` that `keepPreviousCopy` made, not one named by hand. */
function isKeptCopy(name: string, path: string): boolean {
  const prefix = `${basename(path)}.before-`;
  return name.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}T/.test(name.slice(prefix.length));
}

/**
 * The newest `<path>.before-*` copy that parses, or `undefined` when none does. One named by hand comes
 * after all of `keepPreviousCopy`'s. A non-missing/non-parse read failure (permissions, a non-file in its place) throws, as
 * in `readRecoverableJson`: stepping past a copy that could not be read would silently restore
 * an older value.
 */
export async function readPreviousCopyJson(path: string): Promise<unknown | undefined> {
  const directory = dirname(path);
  const prefix = `${basename(path)}.before-`;
  const copies = (await listDirectoryNames(directory))
    .filter((name) => name.startsWith(prefix))
    .sort()
    .reverse();
  for (const name of new Set([...copies.filter((copy) => isKeptCopy(copy, path)), ...copies])) {
    const value = await readRecoverableJson(join(directory, name));
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * The file's JSON, or `undefined` without a file. One that doesn't parse reads as its newest kept copy
 * (logged by path), and throws when it has none.
 */
export async function readJsonOrKeptCopy(path: string): Promise<unknown | undefined> {
  try {
    return await readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
    const kept = await readPreviousCopyJson(path);
    if (kept === undefined) throw error;
    console.error(
      describeError(`[Paseo Subscriptions] ${shownPath(path)} isn't valid JSON; using its newest kept copy`),
    );
    return kept;
  }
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
  { mode, durable = true, createParent = true }: AtomicWriteOptions = {},
): Promise<void> {
  const directory = dirname(path);
  if (createParent) await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomBytes(6).toString("hex")}.tmp`);
  const file = await open(temporary, "wx", mode ?? 0o600);
  try {
    try {
      // The umask cuts the mode given to `open`.
      if (mode !== undefined && ((await file.stat()).mode & 0o777) !== mode) await file.chmod(mode);
      // Every text file this plugin writes is UTF-8.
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
  if (durable) await syncPath(directory);
}

/**
 * Flushes a file, or the renames in a directory, to disk. Throws when that fails: a crash could undo
 * them. Windows only flushes what's open for writing, which a directory can't be.
 */
export async function syncPath(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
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
      // `writeFile` writes everything or throws; `write` can stop short on a full disk.
      await dest.writeFile(await source.readFile());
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
 * write never destroys the only copy of a secret. Throws when it can't (see `keepPreviousCopyLogged`).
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
  // The copy exists now. Failing to flush or prune must not read as "no copy was kept" and stop the write.
  const directory = dirname(path);
  await syncPath(directory).catch(() => undefined);
  const names = (await listDirectoryNames(directory).catch(() => [] as string[]))
    .filter((name) => isKeptCopy(name, path))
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
 * and re-thrown, so the caller stops instead of replacing the file with no undo.
 */
export async function keepPreviousCopyLogged(path: string, now: () => number = () => Date.now()): Promise<void> {
  try {
    await keepPreviousCopy(path, now);
  } catch (error) {
    console.error(
      describeError(
        `[Paseo Subscriptions] could not keep a copy of ${basename(path)} before replacing it: ${describeError(error)}`,
      ),
    );
    throw error;
  }
}
