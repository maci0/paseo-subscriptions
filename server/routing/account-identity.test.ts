import { describe, expect, it } from "vitest";
import { sameAccountIdentity, sameEmail } from "./account-identity";

describe("account identity compatibility", () => {
  it("conservatively rejects a workspace duplicate when the member is unknown", () => {
    expect(
      sameAccountIdentity(
        "codex",
        { identity: "chatgpt|team", email: null },
        { identity: "chatgpt|team|member@example.com", email: "member@example.com" },
        true,
      ),
    ).toBe(true);
  });

  it("matches a Codex key read without its workspace by its email alone", () => {
    const member = { identity: "chatgpt|team|member@example.com", email: "member@example.com" };
    expect(
      sameAccountIdentity("codex", member, {
        identity: "chatgpt-email|member@example.com|team",
        email: "Member@example.com",
      }),
    ).toBe(true);
    expect(
      sameAccountIdentity("codex", member, {
        identity: "chatgpt-email|other@example.com|team",
        email: "other@example.com",
      }),
    ).toBe(false);
  });

  it("does not match unknown identities", () => {
    expect(
      sameAccountIdentity(
        "codex",
        { identity: null, email: "me@example.com" },
        { identity: null, email: "me@example.com" },
      ),
    ).toBe(false);
  });

  it("does not treat two members of one workspace as the same account", () => {
    expect(
      sameAccountIdentity(
        "codex",
        { identity: "chatgpt|ws|a@example.com", email: "a@example.com" },
        { identity: "chatgpt|ws|b@example.com", email: "b@example.com" },
      ),
    ).toBe(false);
  });

  it("keeps Claude identity comparison exact", () => {
    expect(
      sameAccountIdentity(
        "claude",
        { identity: "org-a|me@example.com", email: "me@example.com" },
        { identity: "org-b|me@example.com", email: "me@example.com" },
      ),
    ).toBe(false);
  });

  it("treats NFC and NFD spellings of one email as the same account", () => {
    expect(
      sameAccountIdentity(
        "claude",
        { identity: "personal|zo\u00eb@example.com", email: "zo\u00eb@example.com" },
        { identity: "PERSONAL|zoe\u0308@example.com", email: "zoe\u0308@example.com" },
      ),
    ).toBe(true);
    expect(
      sameAccountIdentity(
        "codex",
        { identity: "chatgpt|ws|zo\u00eb@example.com", email: "zo\u00eb@example.com" },
        { identity: "chatgpt|ws|zoe\u0308@example.com", email: "zoe\u0308@example.com" },
      ),
    ).toBe(true);
    expect(sameEmail("zo\u00eb@example.com", "ZOE\u0308@EXAMPLE.COM")).toBe(true);
    expect(sameEmail("stra\u00dfe@example.com", "STRASSE@example.com")).toBe(false);
  });
});
