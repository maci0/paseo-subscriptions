import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  allowedUrl,
  armLoginTimeout,
  availability,
  LOGIN_CHILD_TIMEOUT_MS,
  run,
  stripAnsi,
  urlFromOutput,
} from "./run-command";

const NODE = process.execPath;
const MIB = 1024 * 1024;

it.skipIf(process.platform === "win32")(
  "finds a CLI using the environment passed to the availability probe",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "zerosub-availability-"));
    try {
      writeFileSync(join(root, "fixture-cli"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      await expect(availability("fixture-cli", ["--version"], "missing", { PATH: root })).resolves.toEqual({
        ok: true,
        detail: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

describe.concurrent("run", () => {
  it("captures stdout, stderr and the exit code", async () => {
    const result = await run(NODE, ["-e", 'process.stdout.write("out\\n"); process.stderr.write("err\\n");'], {
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ code: 0, stdout: "out\n", stderr: "err\n", timedOut: false });
  });

  it.each(["sec,ret", "sec;ret", "sec(ret", "sec ret", `sec${"x".repeat(80)}`])(
    "hides a proxy password in stderr whole: %s",
    async (password) => {
      const said = `proxy http://ada:${password}@squid.example:3128 failed`;
      const { stderr } = await run(NODE, ["-e", "process.stderr.write(process.env.SAID)"], {
        env: { ...process.env, SAID: said },
      });
      expect(stderr).toBe("proxy http://ada:•••:3128 failed");
    },
  );

  it("keeps personal data a CLI names out of stderr, leaving stdout alone", async () => {
    const result = await run(
      NODE,
      [
        "-e",
        'process.stdout.write("zoe@example.com\\n"); process.stderr.write("failed for zoe@example.com at /Users/zoe/x\\n");',
      ],
      { timeoutMs: 10_000 },
    );
    expect(result.stdout).toBe("zoe@example.com\n");
    expect(result.stderr).not.toContain("zoe@example.com");
    expect(result.stderr).not.toContain("/Users/zoe");
  });

  it("keeps multi-byte characters intact across chunk boundaries", async () => {
    const result = await run(NODE, ["-e", 'process.stdout.write("€".repeat(100000))'], { timeoutMs: 10_000 });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("€".repeat(100000));
  });

  it("has no exit code for a command that isn't installed", async () => {
    const result = await run("zerosub-no-such-command", [], { timeoutMs: 10_000 });
    expect(result).toMatchObject({ code: null, timedOut: false, stderr: expect.stringContaining("ENOENT") });
  });

  it("times out a hanging child", async () => {
    const result = await run(NODE, ["-e", "setTimeout(() => {}, 30_000)"], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "reports failure when a timed-out child exits cleanly on SIGTERM",
    async () => {
      const result = await run("/bin/sh", ["-c", "trap 'exit 0' TERM; printf ready; sleep 30"], { timeoutMs: 1_000 });
      expect(result).toMatchObject({ timedOut: true, code: null, stdout: "ready" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "kills a descendant that ignores SIGTERM after its parent exits",
    async () => {
      const marker = join(tmpdir(), `zerosub-term-grandchild-${process.pid}-${Date.now()}`);
      // Survives SIGTERM and says so 500 ms later. A shell is ready well inside the timeout.
      const descendant = `trap 'sleep 0.5; echo alive > "$MARKER"' TERM; printf ready; sleep 3`;
      try {
        const result = await run("/bin/sh", ["-c", `(${descendant}) & wait`], {
          env: { ...process.env, MARKER: marker },
          timeoutMs: 1_000,
        });
        expect(result).toMatchObject({ timedOut: true, stdout: "ready" });
        await new Promise((resolve) => setTimeout(resolve, 800));
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(marker, { force: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "escalates to SIGKILL when the child ignores SIGTERM",
    async () => {
      const started = Date.now();
      const result = await run("/bin/sh", ["-c", "trap '' TERM; exec sleep 30"], {
        timeoutMs: 200,
      });
      expect(result.timedOut).toBe(true);
      expect(result.code).toBeNull();
      // 200 ms timeout + 2 s SIGKILL delay: proves we waited for the escalation instead of hanging.
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "kills processes the child started too when it times out",
    async () => {
      // The grandchild shares the child's process group (it doesn't detach), writes a marker after
      // the timeout, and must be gone with the child instead of outliving it.
      const marker = join(tmpdir(), `zerosub-grandchild-${process.pid}-${Date.now()}`);
      const started = Date.now();
      try {
        const result = await run(
          NODE,
          [
            "-e",
            `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(
              `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 1200)`,
            )}], { stdio: "inherit" }); setTimeout(() => {}, 30_000);`,
          ],
          { timeoutMs: 300 },
        );
        expect(result.timedOut).toBe(true);
        // Fail fast if the marker appears; otherwise wait out its 1200 ms timer (plus load
        // margin, counted from spawn) before concluding the group kill worked. A single fixed
        // sleep after `run` returns flakes when that return itself was delayed.
        while (!existsSync(marker) && Date.now() - started < 2_500) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(marker, { force: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "finishes once the child exits, though a process it started keeps the output open",
    async () => {
      const started = Date.now();
      const result = await run(
        NODE,
        [
          "-e",
          'require("node:child_process").spawn("sleep", ["10"], { stdio: "inherit", detached: true }).unref(); process.stdout.write("done\\n");',
        ],
        { timeoutMs: 750 },
      );
      expect(result).toEqual({ code: 0, stdout: "done\n", stderr: "", timedOut: false });
      expect(Date.now() - started).toBeLessThan(5_000);
    },
    15_000,
  );

  it("caps output past 1 MiB and reports the limit first", async () => {
    const result = await run(
      NODE,
      ["-e", 'process.stdout.write("x".repeat(2 * 1024 * 1024)); process.stderr.write("late\\n");'],
      { timeoutMs: 10_000 },
    );
    expect(result.code).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.stderr.split("\n")[0]).toBe("Command output exceeded the 1 MiB limit.");
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(MIB);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeGreaterThan(MIB - 8);
  });

  it("keeps the output within the byte limit when it ends mid-character", async () => {
    const result = await run(NODE, ["-e", `process.stdout.write("€".repeat(${Math.ceil(MIB / 3)}))`], {
      timeoutMs: 10_000,
    });
    expect(Buffer.byteLength(result.stdout, "utf8")).toBe(MIB - 1);
    expect(result.stdout.slice(-2)).toBe("€€");
  });

  it.skipIf(process.platform === "win32")(
    "reports the output limit, not a timeout, when a spewing child ignores SIGTERM",
    async () => {
      // Install the trap and fill the pipe without racing runtime startup against the deadline.
      const result = await run(
        "/bin/sh",
        ["-c", "trap '' TERM; printf '%2097152s' ''; while sleep 1; do printf '%65536s' ''; done"],
        { timeoutMs: 300 },
      );
      expect(result.code).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.stderr.split("\n")[0]).toBe("Command output exceeded the 1 MiB limit.");
      expect(Buffer.byteLength(result.stdout, "utf8")).toBe(MIB);
    },
    15_000,
  );
});

describe("sign-in URL allowlist", () => {
  it("accepts an https URL on an allowed host, or a subdomain when asked", () => {
    expect(urlFromOutput("open https://accounts.x.ai/oauth2/device?user_code=WXYZ-2345 now", ["x.ai"], true)).toBe(
      "https://accounts.x.ai/oauth2/device?user_code=WXYZ-2345",
    );
    expect(urlFromOutput("https://auth.x.ai/oauth2/authorize?s=1", ["x.ai"])).toBeNull();
    expect(allowedUrl("https://auth.openai.com/login", ["openai.com"], true)).toBe("https://auth.openai.com/login");
  });

  it("rejects look-alike hosts, user-info tricks, plain http and embedded credentials", () => {
    expect(urlFromOutput("https://evil.example/phish/oauth/authorize?x=1", ["anthropic.com", "claude.ai"])).toBeNull();
    expect(urlFromOutput("https://accounts.google.com.evil.example/signin", ["accounts.google.com"])).toBeNull();
    expect(urlFromOutput("https://accounts.google.com@evil.example/signin", ["accounts.google.com"])).toBeNull();
    expect(urlFromOutput("http://claude.ai/oauth/authorize", ["claude.ai"])).toBeNull();
    expect(allowedUrl("https://user:pass@claude.ai/oauth/authorize", ["claude.ai"])).toBeNull();
    expect(allowedUrl("javascript:alert(1)", ["claude.ai"])).toBeNull();
    expect(allowedUrl("file:///etc/passwd", ["claude.ai"])).toBeNull();
    expect(allowedUrl(null, ["claude.ai"])).toBeNull();
    expect(allowedUrl(42, ["claude.ai"])).toBeNull();
  });

  it("stripAnsi removes colors, hyperlinks and cursor moves, and turns CR into LF", () => {
    const esc = "\u001b";
    expect(stripAnsi(`${esc}[31mred${esc}[0m plain`)).toBe("red plain");
    expect(stripAnsi(`${esc}]8;;https://example.com/${esc}\\link${esc}]8;;${esc}\\ done`)).toBe("link done");
    expect(stripAnsi(`a${esc}[2K${esc}[1Ab`)).toBe("ab");
    expect(stripAnsi("line1\rline2\r\nline3")).toBe("line1\nline2\n\nline3");
    expect(stripAnsi("plain text \u20ac")).toBe("plain text \u20ac");
    // An unterminated OSC has no terminator to match; only its ESC is stripped by the
    // single-character pass, so the payload is left visible, not swallowed.
    expect(stripAnsi(`${esc}]8;;https://example.com unfinished`)).toBe("8;;https://example.com unfinished");
  });

  it("filters by path when asked, so a device page is not taken for a browser link", () => {
    const out = "https://accounts.x.ai/oauth2/device https://auth.x.ai/oauth2/authorize?s=1";
    expect(urlFromOutput(out, ["x.ai"], true, "/oauth2/device")).toBe("https://accounts.x.ai/oauth2/device");
    expect(urlFromOutput(out, ["x.ai"], true, "/oauth2/authorize")).toBe("https://auth.x.ai/oauth2/authorize?s=1");
  });

  it("rejects user-info tricks on every login host, including cursor and google", () => {
    expect(
      urlFromOutput("https://cursor.com@evil.example/loginDeepControl?x=1", ["cursor.com", "cursor.sh"], true),
    ).toBeNull();
    expect(urlFromOutput("https://accounts.google.com@evil.example/signin", ["accounts.google.com"])).toBeNull();
    expect(urlFromOutput("https://cursor.com.evil.example/loginDeepControl", ["cursor.com"], true)).toBeNull();
    expect(urlFromOutput("https://evilcursor.com/loginDeepControl", ["cursor.com"], true)).toBeNull();
  });
});

describe("armLoginTimeout", () => {
  it("fires once at LOGIN_CHILD_TIMEOUT_MS and stays quiet when cleared", () => {
    vi.useFakeTimers();
    try {
      const fired = vi.fn();
      const cleared = vi.fn();
      armLoginTimeout(fired);
      clearTimeout(armLoginTimeout(cleared));
      vi.advanceTimersByTime(LOGIN_CHILD_TIMEOUT_MS - 1);
      expect(fired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(fired).toHaveBeenCalledTimes(1);
      expect(cleared).not.toHaveBeenCalled();
      expect(LOGIN_CHILD_TIMEOUT_MS).toBe(15 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
