import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FamilyAdapter } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { findAccount, StateStore, type StoredState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

let root: string;
let previousHome: string | undefined;
/** Services created by this test, stopped at teardown. */
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-remove-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const WORK = "codex-aaaaaaaaaaaa";
const NAMED = "3f9c2a4e-1b7d-4c55-9a0e-2d8f6b1c7e90";
const UNTITLED = "b81e7d0c-55a2-4f3e-8c19-6a7d2e4f0b13";
const ELSEWHERE = "0d4e8f21-7c3a-4b9e-a512-9e6f3c2b1a07";
const UNSTARTED = "c7a1e5d9-2f4b-4e8a-b3c6-1d9e7f0a5b24";

const accounts = () =>
  [
    {
      id: "codex-main",
      family: "codex",
      label: "CLI",
      autoLabel: false,
      kind: "main",
      home: null,
      createdAt: "2026-11-01T00:00:00Z",
    },
    {
      id: WORK,
      family: "codex",
      label: "work",
      autoLabel: false,
      kind: "managed",
      home: join(root, "paseo-subscriptions", "data", "homes", WORK),
      createdAt: "2026-11-01T00:00:00Z",
    },
  ] as StoredState["accounts"];

/** A Codex agent as Paseo lists it; `history`: it has been sent a message, so its thread belongs to the account. */
const agent = (id: string, title: string | null, history = true) => ({
  id,
  provider: "codex",
  status: "idle",
  title,
  labels: {},
  archivedAt: null,
  lastUserMessageAt: history ? "2026-11-30T18:00:00.000Z" : null,
  updatedAt: "2026-11-30T18:00:00.000Z",
});

async function setUp(state: Partial<StoredState>, agents: ReturnType<typeof agent>[]) {
  const store = new StateStore(join(root, "paseo-subscriptions", "data", "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  const archivedIds: string[] = [];
  // A ChatGPT conversation can't change accounts in place.
  const codex: FamilyAdapter = { ...absentPi(), family: "codex", portable: false };
  const paseo = {
    agents: {
      list: async () => ({
        entries: agents.filter((entry) => !archivedIds.includes(entry.id)).map((entry) => ({ agent: entry })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => ({
          agent: agents.find((entry) => entry.id === id && !archivedIds.includes(entry.id)) ?? null,
        }),
        archive: async () => {
          archivedIds.push(id);
        },
      }),
    },
  };
  const service = new Service({ claude: { ...absentPi(), family: "claude" }, codex, pi: absentPi() } as never, store, {
    resolve: async () => ({ codex: "codex" as const }),
  } as unknown as FamilyResolver);
  services.push(service);
  /** The refusal removing the work account gets; null when it's removed. */
  const refusal = (archive?: string[]) =>
    service.remove(paseo as never, WORK, false, archive).then(
      () => null,
      (error: unknown) => (error as Error).message,
    );
  return { store, service, paseo, refusal, archivedIds };
}

const bound = (id: string) =>
  ({ [id]: { accountId: WORK, source: "thread", at: "2026-11-30T18:00:00Z" } }) as StoredState["bindings"];

describe("removing a ChatGPT account its conversations still run on", () => {
  it("names each one by title, or as untitled, with its full agent ID, and keeps the account", async () => {
    const state = {
      accounts: accounts(),
      bindings: {
        ...bound(NAMED),
        [ELSEWHERE]: { accountId: "codex-main", source: "user", at: "2026-11-30T18:00:00Z" },
      } as StoredState["bindings"],
      sessions: {
        [UNTITLED]: { accountId: WORK, family: "codex", openedAt: "2026-11-30T18:00:00Z" },
        [UNSTARTED]: { accountId: WORK, family: "codex", openedAt: "2026-11-30T18:00:00Z" },
      } as StoredState["sessions"],
    } satisfies Partial<StoredState>;
    const { store, refusal } = await setUp(state, [
      agent(NAMED, "Fix the build"),
      agent(UNTITLED, null),
      // On another account, and one never sent a message (which can move): neither keeps it.
      agent(ELSEWHERE, "Release notes"),
      agent(UNSTARTED, "Try the new parser", false),
    ]);

    const message = await refusal();
    expect(message).toBe(
      [
        "2 ChatGPT conversations still run on work and can't move to another account:",
        `• “Fix the build” (${NAMED})`,
        `• Untitled agent (${UNTITLED})`,
        "Archive them (the work stays in your files), then remove work. To keep working on one, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.",
      ].join("\n"),
    );
    expect(message).not.toContain(ELSEWHERE);
    expect(message).not.toContain("Release notes");
    expect(message).not.toContain(UNSTARTED);

    const after = await store.read();
    expect(findAccount(after, WORK)).toMatchObject({ label: "work", kind: "managed" });
    expect(after.bindings).toEqual(state.bindings);
    expect(after.sessions).toEqual(state.sessions);
    expect(after.cleanup).toEqual({});
  });

  it.each([
    ["spread over several lines", "“Fix the build”", "Fix\n  the   build "],
    ["blank", "Untitled agent", " \n "],
    ["too long", `“${"x".repeat(79)}…”`, "x".repeat(500)],
  ])("lists one whose title is %s on a line of its own, as %s", async (_, shown, title) => {
    const { refusal } = await setUp({ accounts: accounts(), bindings: bound(NAMED) }, [agent(NAMED, title)]);
    expect(await refusal()).toBe(
      [
        "1 ChatGPT conversation still runs on work and can't move to another account:",
        `• ${shown} (${NAMED})`,
        "Archive it (the work stays in your files), then remove work. To keep working on it, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.",
      ].join("\n"),
    );
  });

  it("names at most ten and counts the rest", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `agent-${String(index).padStart(2, "0")}`);
    const bindings = Object.assign({}, ...ids.map(bound)) as StoredState["bindings"];
    const { refusal } = await setUp(
      { accounts: accounts(), bindings },
      ids.map((id) => agent(id, id)),
    );
    const lines = (await refusal())?.split("\n") ?? [];
    expect(lines[0]).toMatch(/^12 ChatGPT conversations/);
    expect(lines.slice(1, -1)).toEqual([...ids.slice(0, 10).map((id) => `• “${id}” (${id})`), "• and 2 more"]);
  });

  it("lists held conversations and archives idle ones before removing the account", async () => {
    const { store, service, paseo, archivedIds } = await setUp(
      { accounts: accounts(), bindings: { ...bound(NAMED), ...bound(UNTITLED) } },
      [agent(NAMED, "Fix the build"), agent(UNTITLED, null)],
    );
    expect(await service.heldConversations(paseo as never, WORK)).toEqual([
      { agentId: NAMED, title: "Fix the build" },
      { agentId: UNTITLED, title: null },
    ]);
    const removed = await service.remove(paseo as never, WORK, false, [NAMED, UNTITLED]);
    expect(removed.archived).toBe(2);
    expect(archivedIds).toEqual([NAMED, UNTITLED]);
    expect(findAccount(await store.read(), WORK)).toBeUndefined();
  });

  it("leaves a working conversation unarchived and refuses removal", async () => {
    const busy = { ...agent(NAMED, "Building"), status: "running" };
    const { refusal, archivedIds, store } = await setUp(
      { accounts: accounts(), bindings: { ...bound(NAMED), ...bound(UNTITLED) } },
      [busy, agent(UNTITLED, null)],
    );
    const message = await refusal([NAMED, UNTITLED]);
    expect(archivedIds).toEqual([UNTITLED]);
    expect(message).toContain("Archived 1 conversation.");
    expect(message).toContain("working right now");
    expect(findAccount(await store.read(), WORK)).toBeDefined();
  });
});
