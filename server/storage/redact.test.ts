import { describe, expect, it } from "vitest";
import { redactEmail, redactHomePaths, redactPersonalData } from "../../shared/text";
import { logLine } from "../service";
import { describeError, maskProxyInText, redactSecrets } from "./redact";

describe("maskProxyInText", () => {
  it("hides passwords embedded in free text, leaving credential-free URLs alone", () => {
    expect(maskProxyInText("connect failed: http://user:secret@proxy.example:8443 refused")).toBe(
      "connect failed: http://user:•••@proxy.example:8443 refused",
    );
    expect(maskProxyInText("see https://example.com/a:b@2 and http://127.0.0.1:7890")).toBe(
      "see https://example.com/a:b@2 and http://127.0.0.1:7890",
    );
  });
});

describe("redactEmail", () => {
  it("drops a standalone account email, vowels and all", () => {
    expect(redactEmail("no account for zoë@example.com")).toBe("no account for •••");
    expect(redactEmail("signed in as Ada@Example.com (plus)")).toBe("signed in as ••• (plus)");
  });

  it("drops the whole identity key embedding an email", () => {
    expect(redactEmail("chatgpt|acc-1|ada@example.com is taken")).toBe("••• is taken");
    expect(redactEmail("chatgpt-email|ada@example.com|plus is taken")).toBe("••• is taken");
    expect(redactEmail("personal|ada@example.com")).toBe("•••");
    expect(redactEmail("org-123|ada@example.com refused")).toBe("••• refused");
    expect(redactEmail("cursor|personal|ada@example.com")).toBe("•••");
    expect(redactEmail("grok|team-1|user-1 refused")).toBe("••• refused");
    expect(redactEmail("cursor|456|123 refused")).toBe("••• refused");
  });

  it("leaves ordinary error text alone", () => {
    expect(redactEmail("provider config unreadable: ENOENT")).toBe("provider config unreadable: ENOENT");
    expect(redactEmail("HTTP 400 from model@v2 gateway")).toBe("HTTP 400 from model@v2 gateway");
  });
});

describe("redactHomePaths", () => {
  it("collapses the username out of macOS and Linux home paths", () => {
    expect(redactHomePaths("ENOENT /Users/ada/.claude/settings.json", "")).toBe("ENOENT ~/.claude/settings.json");
    expect(redactHomePaths("open /home/bob/.paseo/x failed", "")).toBe("open ~/.paseo/x failed");
  });

  it("collapses an exact home prefix when given", () => {
    expect(redactHomePaths("at /data/ada-home/x", "/data/ada-home")).toBe("at ~/x");
  });

  it("collapses a bare home root in an error, so the account home itself names no one", () => {
    expect(redactHomePaths("failed at /Users/ada done", "")).toBe("failed at ~ done");
    expect(redactHomePaths("failed at /home/bob", "")).toBe("failed at ~");
    expect(redactHomePaths("left /Users/ada, unchanged", "")).toBe("left ~ unchanged");
    expect(redactHomePaths("at C:\\Users\\ada done", "")).toBe("at C:\\~ done");
  });

  it("replaces the given home only where its path ends, and never a home of /", () => {
    expect(redactHomePaths("/srv/al/x, /srv/alice/x and /srv/al", "/srv/al")).toBe("~/x, /srv/alice/x and ~");
    expect(redactHomePaths("at /srv/al/x", "/srv/al/")).toBe("at ~/x");
    expect(redactHomePaths("at /var/log/paseo.log", "/")).toBe("at /var/log/paseo.log");
  });

  it("leaves non-home paths alone", () => {
    expect(redactHomePaths("at /var/log/paseo.log", "")).toBe("at /var/log/paseo.log");
  });
});

describe("describeError", () => {
  // Unbounded patterns take quadratic time on these: seconds to minutes, against 0.3 s here. It's CPU
  // time that's limited, and the timeout is long, so a busy host doesn't fail it.
  it.each([
    ["letters", "ab"],
    ["base64", "aGVsbG8gd29ybGQh/+"],
    ["dashes", "a-"],
    ["names", "token-"],
    ["identity separators", "ab|"],
    ["addresses", "a@"],
    ["dotted", "a."],
    ["ARNs", "arn:aws:iam::"],
  ])("stays fast on a long run of %s", { timeout: 60_000 }, (_name, unit) => {
    const text = unit.repeat(300_000 / unit.length);
    const before = process.cpuUsage();
    describeError(text);
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(2_000);
  });

  it("is one line with personal data removed", () => {
    expect(describeError(new Error("line one\nada@example.com at /Users/ada/f"), "/Users/ada")).toBe(
      "line one ••• at ~/f",
    );
    expect(describeError("plain failure")).toBe("plain failure");
  });

  it("redactPersonalData applies both redactions", () => {
    expect(redactPersonalData("ada@example.com /Users/ada/.codex")).toBe("••• ~/.codex");
  });

  it("describeError also drops credential-shaped values", () => {
    expect(describeError(new Error("Bearer sk-ant-api03-secretsecret failed"))).not.toContain("secretsecret");
    expect(describeError("plain failure")).toBe("plain failure");
  });
});

describe("redactSecrets", () => {
  it("drops credential-shaped values a CLI error can echo", () => {
    expect(redactSecrets("Authorization: Bearer sk-ant-api03-secretsecret")).not.toContain("secretsecret");
    expect(redactSecrets("x-api-key: sk-proj-abc123def456ghi789")).not.toContain("abc123def456");
    expect(redactSecrets("AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")).not.toContain("EXAMPLEKEY");
    expect(redactSecrets("Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==")).not.toContain("dXNlcjpwYXNzd29yZA");
    expect(redactSecrets("failed token=ghp_1234567890abcdefghij")).not.toContain("ghp_");
    expect(redactSecrets("key AKIAIOSFODNN7EXAMPLE refused")).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redactSecrets('password="hunter2secret" rejected')).not.toContain("hunter2");
  });

  it("drops secrets in JSON, also JSON quoted inside a string", () => {
    for (const [text, secret] of [
      ['{"access_token":"fake-jwt-value","expires_in":3600}', "fake-jwt-value"],
      ['{"api_key": "fake \\"quoted\\" key"}', "quoted"],
      ["{'password': 'hunter22'}", "hunter22"],
      ['"body": "{\\"refresh_token\\":\\"fake-refresh\\"}"', "fake-refresh"],
      ['{"account_id":"acc_1234567890abcdef"}', "acc_1234567890abcdef"],
    ] as const)
      expect(describeError(text), text).not.toContain(secret);
    expect(describeError('{"access_token":"fake-jwt-value","expires_in":3600}')).toContain('"expires_in":3600');
  });

  it("drops the key shapes of every provider it routes", () => {
    for (const key of [
      `xai-${"a".repeat(40)}`,
      `ghs_${"a".repeat(36)}`,
      `ASIA${"A".repeat(16)}`,
      `AIza${"a".repeat(35)}`,
      `ya29.${"a".repeat(40)}`,
    ])
      expect(redactSecrets(`refused ${key} here`)).toBe("refused ••• here");
  });

  it("drops a separator-less secret echo a CLI or fetch error can produce", () => {
    const value = "AZURESECRETKEYVALUE1234567890";
    for (const echo of [
      `api-key ${value} refused`,
      `x-api-key ${value} refused`,
      `api key ${value} refused`,
      `api_key ${value} refused`,
      `apikey ${value} refused`,
      `secret ${value} refused`,
      `password ${value} refused`,
      `token ${value} refused`,
      `credential ${value} refused`,
      `Authorization ${value} refused`,
    ])
      expect(redactSecrets(echo), echo).not.toContain(value);
    expect(describeError(`api key ${value} refused`)).not.toContain(value);
  });

  it("leaves ordinary error text alone", () => {
    expect(redactSecrets("HTTP 429 after 3 retries at /tmp/x")).toBe("HTTP 429 after 3 retries at /tmp/x");
    expect(redactSecrets("token count 12345 for model")).toBe("token count 12345 for model");
    expect(redactSecrets("secret santa claus is coming")).toBe("secret santa claus is coming");
    expect(redactSecrets("password expired for user bob")).toBe("password expired for user bob");
    expect(redactSecrets("invalid token provided")).toBe("invalid token provided");
  });

  it("masks a proxy password a CLI error echoes, so daemon logs never carry it", () => {
    const masked = describeError("connect failed: http://user:secret@proxy.example:8443 refused");
    expect(masked).not.toContain("secret");
    expect(masked).toContain("•••");
    expect(describeError("through http://127.0.0.1:7890 refused")).toBe("through http://127.0.0.1:7890 refused");
    expect(describeError("could not reach http://token:s3cr3t@proxy.example")).not.toContain("s3cr3t");
  });

  it("drops identity ids a CLI error can echo, without touching ordinary text", () => {
    expect(describeError("arn:aws:iam::123456789012:user/ada refused")).not.toContain("/ada");
    expect(describeError("arn:aws:sts::123456789012:assumed-role/Admin/ada refused")).not.toContain("Admin/ada");
    expect(describeError("arn:aws:iam::123456789012:role/Admin refused")).toContain("role/");
    for (const [pair, leaked] of [
      ["organizationId=550e8400-e29b-41d4-a716-446655440000 refused", "550e8400-e29b-41d4-a716-446655440000"],
      ["orgUuid: 9f8e7d6c-5b4a-4321-9876-abcdef123456 refused", "9f8e7d6c-5b4a-4321-9876-abcdef123456"],
      ["workspace_id=ws_1234567890abcdef refused", "ws_1234567890abcdef"],
      ["account_id=acc_1234567890abcdef refused", "acc_1234567890abcdef"],
      ["user_id: user-1234567890abcdef refused", "user-1234567890abcdef"],
      ["team_id=team-1234567890abcdef refused", "team-1234567890abcdef"],
    ] as const)
      expect(describeError(pair)).not.toContain(leaked);
    expect(describeError("arn:aws:s3:::my-bucket refused")).toBe("arn:aws:s3:::my-bucket refused");
    expect(describeError("Could not connect to https://sts.eu-central-1.amazonaws.com/")).toBe(
      "Could not connect to https://sts.eu-central-1.amazonaws.com/",
    );
    expect(describeError("workspace ws-1 refused")).toBe("workspace ws-1 refused");
    expect(describeError("HTTP 400 after 3 retries")).toBe("HTTP 400 after 3 retries");
  });

  it("collapses terminal controls so log text cannot forge lines or escapes", () => {
    const forged = describeError("ok\u001b]8;;http://evil.example\u0007link\u001b]8;;\u0007 done");
    expect(forged).not.toContain("\u001b");
    expect(forged).not.toContain("\u0007");
    expect(describeError("first\u0000second\u007fthird")).toBe("first second third");
    expect(describeError("kept\ttab")).toBe("kept\ttab");
  });
});

describe("log lines (service logLine)", () => {
  it("redacts a full-email account label interpolated into a log message", () => {
    expect(logLine("[Paseo Subscriptions] usage refresh for ada@example.com failed")).not.toContain("ada@example.com");
    expect(logLine("[Paseo Subscriptions] placed a1 on ada@example.com (x)")).toContain("•••");
    expect(logLine("signed in as ada@example.com at /Users/ada/x")).not.toContain("ada");
    expect(logLine("plain line")).toBe("plain line");
  });
});

describe("describeError as whole-line redaction", () => {
  it("redacts labels and paths interpolated into a whole log line and collapses newlines", () => {
    expect(describeError("[Paseo Subscriptions] placed a1 on ada@example.com (x)")).not.toContain("ada@example.com");
    expect(describeError("signed in as ada@example.com at /Users/ada/x")).not.toContain("ada");
    expect(describeError("first\nsecond token=ghp_1234567890abcdefghij")).not.toContain("ghp_");
    expect(describeError("first\nsecond")).toBe("first second");
    expect(describeError("plain line")).toBe("plain line");
  });
});
