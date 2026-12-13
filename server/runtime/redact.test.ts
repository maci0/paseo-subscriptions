import { describe, expect, it } from "vitest";
import { describeError, redactEmail, redactHomePaths, redactPersonalData } from "./redact";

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

  it("leaves non-home paths alone", () => {
    expect(redactHomePaths("at /var/log/paseo.log", "")).toBe("at /var/log/paseo.log");
  });
});

describe("describeError", () => {
  it("is one line with personal data removed", () => {
    expect(describeError(new Error("line one\nada@example.com at /Users/ada/f"), "/Users/ada")).toBe(
      "line one ••• at ~/f",
    );
    expect(describeError("plain failure")).toBe("plain failure");
  });

  it("redactPersonalData applies both redactions", () => {
    expect(redactPersonalData("ada@example.com /Users/ada/.codex")).toBe("••• ~/.codex");
  });
});
