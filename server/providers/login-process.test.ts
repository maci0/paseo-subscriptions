import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginHandle } from "./adapter";
import { AntigravityLogin } from "./antigravity";
import { GrokLogin } from "./grok";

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
    ["Grok", () => new GrokLogin("fake-grok", ["login"], {}), { ok: false, message: "Sign-in was canceled." }],
    ["Antigravity", () => new AntigravityLogin("fake-agy", {}), { ok: false, message: "Sign-in was canceled." }],
  ];
}

it("reads a link whose color codes are split across two writes", async () => {
  const child = childProcess();
  spawn.mockReturnValue(child);
  const login = new GrokLogin("fake-grok", ["login"], {});
  child.stdout.write("Open \u001b[36mhttps://accounts.x.ai/oauth2/authorize?state=abc\u001b[");
  child.stdout.write("0m to sign in\n");
  await vi.waitFor(() => expect(login.progress.url).toBe("https://accounts.x.ai/oauth2/authorize?state=abc"));
  child.emit("close", 0);
  await login.finished;
});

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
