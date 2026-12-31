import { describe, expect, it } from "vitest";
import type { AccountView } from "../../shared/model";
import { cardActions, cardDetails, inOrder, offersSignOut, removeText, splitCardActions } from "./card-actions";

type CardAccount = Parameters<typeof cardActions>[0];

const claude: CardAccount = {
  family: "claude",
  kind: "managed",
  auth: "subscription",
  plan: null,
  status: "ready",
  disabled: false,
  isDefault: false,
  nextAgentUntil: null,
  apiEditable: false,
  proxyEditable: true,
  azure: null,
  bedrock: null,
};
const pi: CardAccount = { ...claude, family: "pi", auth: "api", apiEditable: true };

describe("an account card's buttons", () => {
  it("only offers Mark as available when the quota ceiling allows it", () => {
    expect(cardActions({ ...claude, status: "limited" })).toContain("clear");
    expect(cardActions({ ...claude, status: "limited", ceilingHit: true })).not.toContain("clear");
  });

  it("offers Disable on an account another one can stand in for", () => {
    expect(cardActions(claude)).toContain("toggle");
    expect(cardActions({ ...claude, family: "codex" })).toContain("toggle");
  });

  it("offers no Disable on a Pi account, which nothing would stand in for, but still Enable on one disabled before", () => {
    expect(cardActions(pi)).not.toContain("toggle");
    expect(cardActions({ ...pi, kind: "main", auth: "subscription", apiEditable: false })).not.toContain("toggle");
    expect(cardActions({ ...pi, disabled: true })).toContain("toggle");
    expect(cardActions({ ...pi, status: "disabled" } as AccountView)).toContain("toggle");
  });

  it("offers Next new agent on an account that can take agents, and Cancel on a waiting pick whatever its account has become", () => {
    expect(cardActions(claude)).toContain("next");
    expect(cardActions(pi)).toContain("next");
    expect(cardActions({ ...claude, status: "signed_out" })).not.toContain("next");
    expect(cardActions({ ...claude, disabled: true })).not.toContain("next");
    const waiting = new Date(Date.now() + 60_000).toISOString();
    expect(cardActions({ ...claude, status: "signed_out", nextAgentUntil: waiting })).toContain("next");
    expect(cardActions({ ...claude, disabled: true, nextAgentUntil: waiting })).toContain("next");
  });

  it("hides new picks at the quota maximum and still lets the user cancel a waiting pick", () => {
    const capped: CardAccount = { ...claude, status: "limited", ceilingHit: true };
    expect(cardActions(capped)).not.toContain("next");
    expect(cardActions(capped)).not.toContain("default");
    expect(cardActions({ ...capped, nextAgentUntil: "2026-12-13T12:00:00Z" })).toContain("next");
  });
});

describe("an AWS Bedrock account's card", () => {
  const bedrock = { ...claude, auth: "api" as const, bedrock: {} as NonNullable<AccountView["bedrock"]> };

  it("opens its own settings form, not the API key one, and has no usage to refresh", () => {
    const keys = cardActions(bedrock);
    expect(keys).toContain("bedrock");
    expect(keys).not.toContain("api");
    expect(keys).not.toContain("usage");
  });

  it("says Remove trashes its folder and AWS settings, and its agents move to the default", () => {
    const text = removeText({
      family: "claude",
      auth: "api",
      home: "/h",
      externalHome: false,
      launcher: null,
      azure: null,
      bedrock: bedrock.bedrock,
    });
    expect(text.body).toBe(
      "This deletes the account's token counts. Its folder, with its AWS settings (and access key, if it has one), moves to Paseo Subscriptions' trash and is deleted after 7 days. Agents using it move to the default account; their conversations are kept.",
    );
    expect(text.tooltip).toBe("Remove it and its AWS settings; its agents move to the default");
  });
});

describe("an added Claude account's sessions button", () => {
  it("is offered where the server says whether they're shared, and nowhere else", () => {
    expect(cardActions({ ...claude, sessionsShared: false })).toContain("sessions");
    expect(cardActions({ ...claude, sessionsShared: true })).toContain("sessions");
    expect(cardActions({ ...claude, sessionsShared: null })).not.toContain("sessions");
    expect(cardActions(claude)).not.toContain("sessions");
  });
});

describe("experimental isolated browser profile card actions", () => {
  const withProfile = {
    ...claude,
    browserProfile: {
      enabled: true,
      profileDir: "/p/browser-profiles/claude-1",
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: null,
    },
  };

  it("shows open and reset actions only when experimental isolated browser profiles are enabled and present on the account", () => {
    expect(cardActions(withProfile, true)).toEqual(expect.arrayContaining(["openBrowser", "resetBrowser"]));
    expect(cardActions(withProfile, false)).not.toContain("openBrowser");
    expect(cardActions(withProfile, false)).not.toContain("resetBrowser");
    expect(cardActions(claude, true)).not.toContain("openBrowser");
    expect(cardActions(claude, true)).not.toContain("resetBrowser");
  });
});

describe("a ChatGPT account's Fast mode button", () => {
  const codex: CardAccount = { ...claude, family: "codex", proxyEditable: false };

  it("is offered on a subscription account, and on no other account", () => {
    expect(cardActions(codex)).toContain("fast");
    expect(cardActions({ ...codex, auth: "api", apiEditable: true })).not.toContain("fast");
    const onKey = cardActions({ ...codex, kind: "main", plan: "API key" });
    expect(onKey).not.toContain("fast");
    expect(onKey).not.toContain("priority");
    expect(cardActions({ ...codex, auth: "api", azure: {} as NonNullable<AccountView["azure"]> })).not.toContain(
      "fast",
    );
    expect(cardActions(claude)).not.toContain("fast");
    expect(cardActions(pi)).not.toContain("fast");
    expect(cardActions({ ...codex, family: "grok" })).not.toContain("fast");
  });
});

describe("a card's details and Remove dialog with Grok", () => {
  const removable = (family: AccountView["family"], extra: Partial<AccountView> = {}) =>
    ({
      family,
      kind: "managed",
      auth: "subscription",
      label: "Work",
      home: `/p/homes/${family}-a`,
      externalHome: false,
      launcher: null,
      ...extra,
    }) as AccountView;

  it("offers Grok accounts no usage, key or proxy button", () => {
    for (const family of ["grok"] as const) {
      const keys = cardActions({ ...claude, family, proxyEditable: false });
      expect(keys).toEqual(expect.arrayContaining(["next", "default", "toggle", "rename", "remove"]));
      expect(keys).not.toContain("usage");
      expect(keys).not.toContain("api");
      expect(keys).not.toContain("proxy");
    }
  });

  it("says agents move only for families whose conversations can move", () => {
    for (const family of ["claude", "pi"] as const) {
      expect(removeText(removable(family)).body).toContain("their conversations are kept");
      expect(removeText(removable(family)).tooltip).toContain("its agents move to the default");
    }
    for (const family of ["codex", "grok"] as const) {
      const { body, tooltip } = removeText(removable(family));
      expect(body).not.toContain("their conversations are kept");
      expect(body).toContain("conversations on it can't move: archive them");
      expect(body).toContain("first, or it isn't removed.");
      expect(body.includes("continue it on another account")).toBe(family === "codex");
      expect(tooltip).not.toContain("agents move");
    }
    expect(removeText(removable("grok")).body).toContain("Grok Build conversations on it can't move");
  });

  it("asks about signing out only where the folder stays, and says what happens either way", () => {
    const outside = removable("claude", { externalHome: true, home: "/x/claude-work", launcher: "claude-work.sh" });
    expect(offersSignOut(outside)).toBe(true);
    expect(offersSignOut(removable("claude"))).toBe(false);
    // A Pi account's key is in its folder, which stays.
    expect(offersSignOut(removable("pi", { externalHome: true }))).toBe(false);
    // Nor a Claude API account's: its key is in the folder too (settings.account.json, settings.json).
    expect(offersSignOut(removable("claude", { externalHome: true, auth: "api" }))).toBe(false);
    const kept = removeText(outside);
    expect(kept.body).toContain("only removes the account from Paseo Subscriptions");
    expect(kept.body).toContain("its sign-in, its files and its terminal script claude-work.sh stay as they are");
    expect(kept.tooltip).toContain("Paseo Subscriptions");
    const signingOut = removeText(outside, true);
    expect(signingOut.body).toContain("signs it out on this machine once no agent runs on it");
    expect(signingOut.body).toContain("its files and its terminal script claude-work.sh stay.");
    expect(signingOut.tooltip).toContain("Remove it from Paseo Subscriptions and sign it out");
    // Where it isn't asked, it changes nothing.
    expect(removeText(removable("pi", { externalHome: true }), true)).toEqual(
      removeText(removable("pi", { externalHome: true })),
    );
  });

  it("says a removed account's folder stays in the trash for a week, unless it's the user's own", () => {
    const azure = { endpoint: "https://r.openai.azure.com/openai/v1" } as unknown as AccountView["azure"];
    for (const account of [
      removable("claude"),
      removable("pi"),
      removable("claude", { auth: "api" }),
      removable("codex", { auth: "api", azure }),
    ])
      expect(removeText(account).body).toContain("trash and is deleted after 7 days.");
    const outside = removable("claude", { externalHome: true });
    expect(removeText(outside).body).not.toContain("trash");
    expect(removeText(outside, true).body).not.toContain("trash");
  });

  it("says an API account's key goes with it, not that it's signed out", () => {
    expect(removeText(removable("claude", { auth: "api" })).body).toContain("saved key");
    expect(removeText(removable("claude", { auth: "api" })).body).not.toContain("signs the account out");
  });

  it("gives an Azure OpenAI account its own settings button and says its key and endpoint go with it", () => {
    const azure = { endpoint: "https://r.openai.azure.com/openai/v1" } as unknown as AccountView["azure"];
    const keys = cardActions({ ...claude, family: "codex", auth: "api", proxyEditable: false, azure });
    expect(keys).toContain("azure");
    expect(keys).not.toContain("api");
    const { body } = removeText(removable("codex", { auth: "api", azure }));
    expect(body).toContain("saved key and endpoint");
    expect(body).toContain("ChatGPT conversations on it can't move");
  });

  it("shows the address Anthropic sees on a Claude card, with its key, proxy and script", () => {
    const egress = { ip: "203.0.113.9", country: "US", checkedAt: new Date().toISOString(), error: null };
    const details = cardDetails({
      family: "claude",
      api: { keyKind: "api_key", keyHint: "abcd", baseUrl: null },
      proxy: "http://127.0.0.1:7890",
      egress,
      launcher: "claude-work.sh",
    } as unknown as AccountView);
    expect(details).toBe(
      "Key\u00a0…abcd · Anthropic API\u00a0· via\u00a0http://127.0.0.1:7890\u00a0· IP:\u00a0203.0.113.9\u00a0(US)\u00a0· terminal:\u00a0claude-work.sh",
    );
    expect(
      cardDetails({
        family: "claude",
        api: null,
        proxy: null,
        egress: null,
        launcher: null,
      } as unknown as AccountView),
    ).toBeNull();
    expect(
      cardDetails({ family: "grok", api: null, proxy: null, egress, launcher: null } as unknown as AccountView),
    ).toBeNull();
  });

  it("shows an Antigravity gateway's key, address and proxy, and nothing for a Google sign-in", () => {
    const gateway = {
      family: "antigravity",
      api: { keyKind: "api_key", keyHint: "abcd", baseUrl: "https://gw.example.com" },
      proxy: "http://127.0.0.1:7890",
      egress: null,
      launcher: null,
    } as unknown as AccountView;
    expect(cardDetails(gateway)).toBe("Key\u00a0…abcd · https://gw.example.com\u00a0· via\u00a0http://127.0.0.1:7890");
    expect(cardDetails({ ...gateway, api: null, proxy: null })).toBeNull();
  });
});

describe("a wide card's buttons beside the name", () => {
  it('are the most used three, in the card\'s order, with the rest under "…"', () => {
    const all = ["clear", "next", "default", "toggle", "usage", "proxy", "rename", "remove"] as const;
    expect(splitCardActions(all)).toEqual({
      inline: ["clear", "default", "usage"],
      more: ["next", "toggle", "proxy", "rename", "remove"],
    });
    // Without the most used ones, the first others take their place.
    expect(splitCardActions(["toggle", "api", "proxy", "rename", "remove"])).toEqual({
      inline: ["toggle", "api", "proxy"],
      more: ["rename", "remove"],
    });
  });

  it('are all of them when one more than three would take the place of "…"', () => {
    expect(splitCardActions(["next", "default", "rename", "remove"])).toEqual({
      inline: ["next", "default", "rename", "remove"],
      more: [],
    });
    expect(splitCardActions(["next", "priority", "default", "rename"], 2)).toEqual({
      inline: ["next", "default"],
      more: ["priority", "rename"],
    });
    expect(splitCardActions(["rename"])).toEqual({ inline: ["rename"], more: [] });
  });
});

describe("inOrder", () => {
  it("puts numbered accounts first by number and keeps the rest as they were", () => {
    const accounts = [
      { id: "personal", priority: 3 },
      { id: "a" },
      { id: "team1", priority: 1 },
      { id: "b" },
      { id: "team2", priority: 2 },
    ];
    expect(inOrder(accounts).map((account) => account.id)).toEqual(["team1", "team2", "personal", "a", "b"]);
  });
});
