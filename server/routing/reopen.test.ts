import { describe, expect, it } from "vitest";
import { reopenSession } from "./reopen";

function failing(message: string) {
  return { agents: { ref: () => ({ reload: async () => Promise.reject(new Error(message)) }) } };
}

describe("reopening a session", () => {
  it("reloads the agent through the host", async () => {
    const reloaded: string[] = [];
    const host = {
      agents: {
        ref: (id: string) => ({
          id,
          reload: async function (this: { id: string }) {
            reloaded.push(this.id);
          },
        }),
      },
    };
    expect(await reopenSession(host, "a")).toEqual({ ok: true });
    expect(reloaded).toEqual(["a"]);
  });

  it("reports the host's error as a reload that didn't happen", async () => {
    expect(await reopenSession(failing("Agent a is not loaded"), "a")).toEqual({
      ok: false,
      error: "Agent a is not loaded",
      timedOut: false,
    });
    expect(await reopenSession(failing(""), "a")).toEqual({ ok: false, error: "Reload failed.", timedOut: false });
    // The daemon timing out on its own work is an answer: the reload failed without reopening the session.
    const refused =
      "Timed out closing previous session during refresh requestType=refresh_agent_request code=agent_refresh_failed";
    expect(await reopenSession(failing(refused), "a")).toEqual({ ok: false, error: refused, timedOut: false });
  });

  it("reports an ID the host refuses to look up", async () => {
    const host = {
      agents: {
        ref: (): never => {
          throw new Error("bad id");
        },
      },
    };
    expect(await reopenSession(host, "a")).toEqual({ ok: false, error: "bad id", timedOut: false });
  });

  // Both wordings of the client's timeout (#128).
  it.each(["Timeout waiting for message (60000ms)", "No response to refresh_agent_request after 60000ms"])(
    "says a reload may still finish after: %s",
    async (message) => {
      expect(await reopenSession(failing(message), "a")).toEqual({ ok: false, error: message, timedOut: true });
    },
  );

  it("drops account emails and home usernames the host's error can echo", async () => {
    expect(await reopenSession(failing("no account for ada@example.com at /Users/ada/.claude/x"), "a")).toEqual({
      ok: false,
      error: "no account for ••• at ~/.claude/x",
      timedOut: false,
    });
  });
});
