import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityLogin } from "./antigravity";
import { CursorLogin } from "./cursor";
import { GrokLogin } from "./grok";
import type { LoginHandle } from "./adapter";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

function childProcess() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    pid: undefined as number | undefined,
  });
}

function logins(): Array<[string, () => LoginHandle, { ok: boolean; message: string | null }]> {
  return [
    ["Cursor", () => new CursorLogin("fake-cursor", ["login"], {}), { ok: false, message: "Sign-in was canceled." }],
    ["Grok", () => new GrokLogin("fake-grok", ["login"], {}), { ok: false, message: "Sign-in was canceled." }],
    [
      "Antigravity",
      () => new AntigravityLogin("fake-agy", {}),
      { ok: false, message: "Antigravity sign-in did not finish. Start again for a fresh link." },
    ],
  ];
}

describe.each(logins())("%s sign-in process cleanup", (_name, start, canceled) => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("escalates a canceled sign-in that ignores SIGTERM, and only once", async () => {
    const child = childProcess();
    spawn.mockReturnValue(child);
    const login = start();
    login.cancel();
    login.cancel();
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    child.emit("close", null);
    await expect(login.finished).resolves.toEqual(canceled);
  });

  it("does not signal a child again after it has exited", async () => {
    const child = childProcess();
    spawn.mockReturnValue(child);
    const login = start();
    login.cancel();
    // The cancel grace timer and the sign-in timeout timer; both clear on close below.
    expect(vi.getTimerCount()).toBe(2);
    child.emit("close", null);
    await login.finished;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    login.cancel();
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
  });
});
