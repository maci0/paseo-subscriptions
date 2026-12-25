import type { PluginHookContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { readUpdates } from "./timeline";

type PaseoApi = PluginHookContext["paseo"];

describe("reading a source's updates", () => {
  it("returns pages in ascending order, skipping the watermark and stopping at a receipt", async () => {
    const epoch = "e1";
    const entry = (seq: number, clientMessageId?: string) => ({
      seqStart: seq,
      seqEnd: seq,
      turnId: "turn",
      item: { type: "user_message", text: `Message ${seq}`, clientMessageId },
    });
    const page = (seq: number, ...entries: ReturnType<typeof entry>[]) => ({
      epoch,
      window: { maxSeq: 10 },
      entries,
      startCursor: { epoch, seq },
      hasOlder: true,
      gap: false,
      staleCursor: false,
    });
    const refetch = vi
      .fn()
      .mockResolvedValueOnce(page(9, entry(9), entry(10)))
      .mockResolvedValueOnce(page(6, entry(6), entry(7, "receipt"), entry(8)));
    const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoApi;
    const result = await readUpdates(paseo, "source", { epoch, seq: 6 }, "receipt");
    expect(result.mark).toEqual({ epoch, seq: 10 });
    expect(result.entries.map(({ seqEnd }) => seqEnd)).toEqual([7, 8, 9, 10]);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("refuses older history it can't page instead of treating the scan as complete", async () => {
    // Older rows exist past the watermark, but the page gives no cursor to reach them.
    const page = {
      epoch: "e1",
      window: { maxSeq: 900 },
      hasOlder: true,
      startCursor: null,
      gap: false,
      staleCursor: false,
      entries: [{ item: { type: "user_message", text: "STOP" }, seqStart: 400, seqEnd: 900 }],
    };
    const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => page } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source", { epoch: "e1", seq: 5 })).rejects.toThrow(/complete handoff history/);
  });

  // Paseo pages by each row's first number, and a row of a tool call reaches to where the call finished.
  it("reads on over tool calls that ran in parallel across a page boundary", async () => {
    const rows = [
      { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "Port the parser." } },
      ...Array.from({ length: 700 }, (_, pair) => [
        { seqStart: pair * 4 + 2, seqEnd: pair * 4 + 4, item: { type: "tool_call", callId: `a${pair}` } },
        { seqStart: pair * 4 + 3, seqEnd: pair * 4 + 5, item: { type: "tool_call", callId: `b${pair}` } },
      ]).flat(),
    ];
    const refetch = vi.fn(async ({ cursor, limit }: { cursor?: { seq: number }; limit: number }) => {
      const older = cursor ? rows.filter((row) => row.seqStart < cursor.seq) : rows;
      const entries = older.slice(-limit);
      return {
        epoch: "e1",
        window: { maxSeq: 2_801 },
        entries,
        startCursor: { epoch: "e1", seq: entries[0]?.seqStart },
        hasOlder: older.length > entries.length,
        gap: false,
        staleCursor: false,
      };
    });
    const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoApi;
    expect((await readUpdates(paseo, "source")).entries).toEqual(rows);
    expect(refetch).toHaveBeenCalledTimes(3);
  });

  it("refuses an older page that overlaps the current page", async () => {
    const page = {
      epoch: "e1",
      window: { maxSeq: 8 },
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 8 },
      gap: false,
      staleCursor: false,
      entries: [{ item: { type: "user_message", text: "STOP" }, seqStart: 8, seqEnd: 8 }],
    };
    const refetch = vi
      .fn()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, hasOlder: false });
    const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source")).rejects.toThrow(/history changed/);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("refuses to roll back a saved watermark in the same timeline epoch", async () => {
    const page = {
      epoch: "e1",
      window: { maxSeq: 8 },
      hasOlder: false,
      startCursor: null,
      gap: false,
      staleCursor: false,
      entries: [],
    };
    const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => page } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source", { epoch: "e1", seq: 10 })).rejects.toThrow(/history changed/);
  });
});
