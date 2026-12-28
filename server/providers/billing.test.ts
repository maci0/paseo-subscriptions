import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyFor } from "../storage/proxy-env";
import {
  billingGet,
  billingInstant,
  billingView,
  CODEX_SUBSCRIPTION_URL,
  claudeBilling,
  codexAccessToken,
  codexBilling,
  GROK_PLAN_INFO_URL,
  GROK_SUBSCRIPTIONS_URL,
  grokAccessToken,
  grokBilling,
  grokSessionToken,
  nextMonthly,
  parseCodexPrice,
  parseCodexSubscription,
  parseGrokPlanInfo,
  parseGrokSubscription,
} from "./billing";

const at = (iso: string) => Date.parse(iso);

it("finds the next monthly anniversary after now", () => {
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-18T00:00:00Z"))).toBe("2027-01-15");
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-14T00:00:00Z"))).toBe("2026-12-15");
  // On the anniversary day before its time, that day; after it, next month.
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-15T09:59:59Z"))).toBe("2026-12-15");
  expect(nextMonthly(at("2026-01-15T10:00:00Z"), at("2026-12-15T10:00:00Z"))).toBe("2027-01-15");
  // Right after the start, one month on.
  expect(nextMonthly(at("2026-12-17T00:00:00Z"), at("2026-12-18T00:00:00Z"))).toBe("2027-01-17");
});

it("lands a 29th to 31st start on a shorter month's last day", () => {
  expect(nextMonthly(at("2026-01-31T12:00:00Z"), at("2026-02-01T00:00:00Z"))).toBe("2026-02-28");
  expect(nextMonthly(at("2027-01-31T12:00:00Z"), at("2028-02-01T00:00:00Z"))).toBe("2028-02-29");
  expect(nextMonthly(at("2026-01-31T12:00:00Z"), at("2026-04-01T00:00:00Z"))).toBe("2026-04-30");
  // The clamp is per month: May has its 31st again.
  expect(nextMonthly(at("2026-01-31T12:00:00Z"), at("2026-05-01T00:00:00Z"))).toBe("2026-05-31");
  expect(nextMonthly(at("2026-03-30T00:00:00Z"), at("2027-02-01T00:00:00Z"))).toBe("2027-02-28");
});

it("reads only strict, existing, in-range instants", () => {
  expect(billingInstant("2026-01-15T10:00:00Z")).toBe(at("2026-01-15T10:00:00Z"));
  expect(billingInstant("2026-01-15T10:00:00.123456+02:00")).toBe(at("2026-01-15T08:00:00.123Z"));
  expect(billingInstant(1_768_471_200)).toBe(1_768_471_200_000);
  for (const bad of [
    "2026-02-31T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-15T24:00:00Z",
    "2026-01-15",
    "2026-01-15T10:00:00",
    "1999-01-01T00:00:00Z",
    "2200-01-01T00:00:00Z",
    ` 2026-01-15T10:00:00Z`,
    "x".repeat(100),
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    {},
    ["2026-01-15T10:00:00Z"],
  ])
    expect(billingInstant(bad)).toBeNull();
});

it("estimates Claude's renewal only for an active subscription", () => {
  const now = at("2026-12-18T00:00:00Z");
  const organization = { subscription_status: "active", subscription_created_at: "2026-03-31T08:00:00Z" };
  expect(claudeBilling(organization, now)).toEqual({ date: "2026-12-31", estimated: true });
  expect(claudeBilling({ ...organization, subscription_status: "canceled" }, now)).toBeNull();
  expect(claudeBilling({ ...organization, subscription_created_at: "soon" }, now)).toBeNull();
  // A start in the future is not a subscription that renews.
  expect(claudeBilling({ ...organization, subscription_created_at: "2027-01-01T00:00:00Z" }, now)).toBeNull();
  expect(claudeBilling(null, now)).toBeNull();
  expect(claudeBilling("active", now)).toBeNull();
});

const codexReply = (patch: Record<string, unknown> = {}, entitlement: Record<string, unknown> = {}) => ({
  plan_type: "pro",
  is_active: true,
  billing_period: "monthly",
  billing_currency: "EUR",
  entitlement: { renews_at: "2027-01-15T10:00:00Z", discount: null, applied_discounts: [], ...entitlement },
  ...patch,
});

it("reads a ChatGPT subscription's renewal, change and currency", () => {
  expect(parseCodexSubscription(codexReply())).toEqual({
    billing: { date: "2027-01-15", estimated: false },
    planType: "pro",
    currency: "EUR",
  });
  expect(
    parseCodexSubscription(
      codexReply({}, { scheduled_plan_change: { plan_type: "plus", changes_at: "2027-01-15T10:00:00Z" } }),
    )?.billing,
  ).toEqual({ date: "2027-01-15", estimated: false, next: "Plus" });
  for (const renews_at of [null, "2027-02-15T10:00:00Z"]) {
    const change = { plan_type: "plus", changes_at: "2027-01-20T00:00:00Z" };
    expect(parseCodexSubscription(codexReply({}, { renews_at, scheduled_plan_change: change }))?.billing).toEqual({
      date: "2027-01-20",
      estimated: false,
      next: "Plus",
    });
  }
  // A cancellation wins over a scheduled change and dates the end.
  expect(
    parseCodexSubscription(
      codexReply(
        {},
        { cancels_at: "2027-01-20T00:00:00Z", scheduled_plan_change: { plan_type: "plus", changes_at: 1 } },
      ),
    )?.billing,
  ).toEqual({ date: "2027-01-20", estimated: false, ends: true });
  // No price for yearly, discounted or odd currencies.
  expect(parseCodexSubscription(codexReply({ billing_period: "yearly" }))?.currency).toBeNull();
  expect(parseCodexSubscription(codexReply({}, { discount: { percent: 50 } }))?.currency).toBeNull();
  expect(parseCodexSubscription(codexReply({}, { applied_discounts: [{}] }))?.currency).toBeNull();
  expect(parseCodexSubscription(codexReply({ billing_currency: "eur" }))?.currency).toBeNull();
  expect(parseCodexSubscription(codexReply({ billing_currency: "EUR/../x" }))?.currency).toBeNull();
});

it("refuses hostile or inactive ChatGPT subscription replies", () => {
  expect(parseCodexSubscription(codexReply({ is_active: false }))).toBeNull();
  expect(parseCodexSubscription(codexReply({ is_active: "true" }))).toBeNull();
  expect(parseCodexSubscription(codexReply({}, { renews_at: "2027-02-30T00:00:00Z" }))).toBeNull();
  expect(parseCodexSubscription(codexReply({}, { renews_at: 1e300 }))).toBeNull();
  expect(parseCodexSubscription(codexReply({ entitlement: [] }))).toBeNull();
  for (const bad of [null, "x", 1, [], { __proto__: { is_active: true } }])
    expect(parseCodexSubscription(bad)).toBeNull();
  // A plan name with control or bidi characters, or too long a code, is dropped.
  for (const plan_type of ["pro‮", "a".repeat(41), "../x", ""])
    expect(
      parseCodexSubscription(
        codexReply({}, { scheduled_plan_change: { plan_type, changes_at: "2027-01-15T10:00:00Z" } }),
      )?.billing.next,
    ).toBeUndefined();
  expect(parseCodexSubscription(codexReply({ plan_type: "__proto__x\n" }))?.planType).toBeNull();
});

it("reads a ChatGPT plan's monthly tax-inclusive price only", () => {
  const prices = (month: unknown) => ({ currency_config: { pro: { month } } });
  expect(parseCodexPrice(prices({ amount: 229, tax: "inclusive" }), "pro", "EUR")).toEqual({
    amount: 229,
    currency: "EUR",
  });
  expect(parseCodexPrice(prices({ amount: 22.999, tax: "inclusive" }), "pro", "EUR")?.amount).toBe(23);
  for (const month of [
    { amount: 229, tax: "exclusive" },
    { amount: "229", tax: "inclusive" },
    { amount: -1, tax: "inclusive" },
    { amount: 1e12, tax: "inclusive" },
    null,
  ])
    expect(parseCodexPrice(prices(month), "pro", "EUR")).toBeNull();
  expect(parseCodexPrice(prices({ amount: 1, tax: "inclusive" }), "plus", "EUR")).toBeNull();
  expect(parseCodexPrice({ currency_config: {} }, "constructor", "EUR")).toBeNull();
  expect(parseCodexPrice({ currency_config: {} }, "toString", "EUR")).toBeNull();
});

it("reads the active Grok subscription of the dominant plan", () => {
  const reply = (entry: Record<string, unknown>, extra: unknown[] = []) => ({
    subscriptions: [
      { status: "SUBSCRIPTION_STATUS_EXPIRED", plan: "supergrok", billingPeriodEnd: "2026-01-01T00:00:00Z" },
      { status: "SUBSCRIPTION_STATUS_ACTIVE", plan: "x-premium" },
      ...extra,
      { status: "SUBSCRIPTION_STATUS_ACTIVE", plan: "supergrok", billingPeriodEnd: "2027-01-02T03:00:00Z", ...entry },
    ],
    dominantPlan: { plan: "supergrok", surfaceNames: { SURFACE_DISPLAY: "SuperGrok" } },
  });
  expect(parseGrokSubscription(reply({}))).toEqual({ date: "2027-01-02", estimated: false });
  expect(parseGrokSubscription(reply({ cancelAtPeriodEnd: true }))?.ends).toBe(true);
  expect(parseGrokSubscription(reply({ scheduledChange: { targetPlan: "supergrok.lite" } }))?.next).toBe("Plus");
  expect(parseGrokSubscription(reply({ scheduledChange: { targetPlan: "x\u0000" } }))?.next).toBeUndefined();
  const stale = { status: "SUBSCRIPTION_STATUS_ACTIVE", plan: "supergrok", billingPeriodEnd: "2026-12-01T00:00:00Z" };
  expect(parseGrokSubscription(reply({}, [stale]), at("2026-12-24"))?.date).toBe("2027-01-02");
  expect(parseGrokSubscription(reply({}, [{ ...stale, plan: "" }]))?.date).toBe("2027-01-02");
  // Another plan's active subscription is skipped.
  expect(
    parseGrokSubscription(
      reply({}, [{ status: "SUBSCRIPTION_STATUS_ACTIVE", plan: "other", billingPeriodEnd: "2027-05-01T00:00:00Z" }]),
    )?.date,
  ).toBe("2027-01-02");
  for (const bad of [null, {}, { subscriptions: "x" }, { subscriptions: [null, 1, "x"] }])
    expect(parseGrokSubscription(bad)).toBeNull();
});

it("formats a read as a date and a short note", () => {
  expect(billingView({ date: "2027-01-15", estimated: false })).toEqual({ date: "2027-01-15", estimated: false });
  expect(
    billingView({ date: "2027-01-15", estimated: false, next: "Plus", price: { amount: 22.5, currency: "EUR" } }),
  ).toEqual({ date: "2027-01-15", estimated: false, title: "Plan change", note: "then Plus · €22.50/mo" });
  const priced = (amount: number, currency: string) =>
    billingView({ date: "2027-01-15", estimated: false, price: { amount, currency } }).note;
  expect(priced(100, "USD")).toBe("$100/mo");
  expect(priced(30.5, "CAD")).toBe("30.50 CAD/mo");
  expect(priced(29_000, "KRW")).toBe("29,000 KRW/mo");
  expect(billingView({ date: "2027-01-15", estimated: false, ends: true, next: "Plus" })).toEqual({
    date: "2027-01-15",
    estimated: false,
    title: "Subscription ends",
  });
});

it("takes tokens only from the login file's own fields", () => {
  expect(codexAccessToken({ tokens: { access_token: "fake-token", account_id: "acct-1" } })).toEqual({
    token: "fake-token",
    accountId: "acct-1",
  });
  expect(codexAccessToken({ tokens: { access_token: "fake-token", account_id: "a&b=c" } })).toBeNull();
  expect(codexAccessToken({ tokens: { access_token: "fake token", account_id: "acct-1" } })).toBeNull();
  expect(codexAccessToken({ OPENAI_API_KEY: "fake-key" })).toBeNull();
  expect(
    grokAccessToken({
      other: { key: "other-key", expires_at: "2099-01-01" },
      "https://auth.x.ai::a": { key: "old", expires_at: "2027-01-01" },
      "https://auth.x.ai::b": { key: "new", expires_at: "2027-02-01" },
    }),
  ).toBe("new");
  expect(grokAccessToken({ only: { key: "fake-key" } })).toBe("fake-key");
  expect(grokAccessToken({ only: { refresh_token: "r" } })).toBeNull();
  expect(grokAccessToken([])).toBeNull();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("billingGet", () => {
  it("sends the token only to the pinned hosts over https and follows no redirect", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    for (const url of [
      "http://chatgpt.com/backend-api/subscriptions",
      "https://chatgpt.com.evil.test/x",
      "https://evil.test/?https://chatgpt.com/",
      "https://chatgpt.com:8443/x",
      "https://user@chatgpt.com/x",
      "https://api.anthropic.com/x",
    ])
      await expect(billingGet(null, url, "fake-token")).rejects.toThrow("provider's host");
    expect(fetch).not.toHaveBeenCalled();
    await expect(billingGet(null, `${GROK_SUBSCRIPTIONS_URL}`, "fake-token")).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledWith(
      GROK_SUBSCRIPTIONS_URL,
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer fake-token" }),
      }),
    );
  });

  it("fails without the token in the error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 302, headers: { location: "https://evil.test/" } })),
    );
    const error = await billingGet(null, `${CODEX_SUBSCRIPTION_URL}acct-1`, "fake-secret").catch((e: Error) => e);
    expect(String(error)).toContain("HTTP 302");
    expect(String(error)).not.toContain("fake-secret");
  });

  it("reads Codex billing end to end and degrades to no price when prices fail", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2027-01-01") });
    const fetch = vi.fn(async (url: string) =>
      url.startsWith(CODEX_SUBSCRIPTION_URL)
        ? Response.json(codexReply())
        : Response.json({ currency_config: { pro: { month: { amount: 229, tax: "inclusive" } } } }),
    );
    vi.stubGlobal("fetch", fetch);
    const auth = { tokens: { access_token: "fake-token", account_id: "acct-1" } };
    expect(await codexBilling(null, auth)).toEqual({
      plan: "pro",
      billing: { date: "2027-01-15", estimated: false, note: "€229/mo" },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${CODEX_SUBSCRIPTION_URL}acct-1`,
      "https://chatgpt.com/backend-api/checkout_pricing_config/configs/EUR",
    ]);
    fetch.mockImplementation(async (url: string) =>
      url.startsWith(CODEX_SUBSCRIPTION_URL) ? Response.json(codexReply()) : new Response("x", { status: 500 }),
    );
    expect(await codexBilling(null, auth)).toEqual({ plan: "pro", billing: { date: "2027-01-15", estimated: false } });
    expect(await grokBilling(() => null, {})).toBeNull();
  });
});

it("reads the unified binary's plan info with its Cursor session, not grok.com", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: at("2027-01-01") });
  const fetch = vi.fn(async () =>
    Response.json({ planInfo: { planName: "Ultra", price: "", billingCycleEnd: "1799663944766" }, isMerged: true }),
  );
  vi.stubGlobal("fetch", fetch);
  const proxyFor = vi.fn(() => null);
  const auth = { "cursor::session": { key: "fake-session", expires_at: "2027-01-01T00:00:00Z" } };
  expect(await grokBilling(proxyFor, { "https://unrelated.test::x": { key: "fake" } })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(await grokBilling(proxyFor, auth)).toEqual({
    plan: "Ultra",
    billing: { date: "2027-01-11", estimated: false },
  });
  expect(proxyFor).toHaveBeenCalledWith(GROK_PLAN_INFO_URL);
  expect(fetch).toHaveBeenCalledWith(
    GROK_PLAN_INFO_URL,
    expect.objectContaining({
      method: "POST",
      body: "{}",
      redirect: "error",
      headers: expect.objectContaining({ Authorization: "Bearer fake-session" }),
    }),
  );
  vi.setSystemTime(at("2027-01-12"));
  expect(await grokBilling(proxyFor, auth)).toEqual({ plan: "Ultra", billing: null });
});

it("refuses plan info without a valid billing cycle end", () => {
  for (const bad of [
    null,
    {},
    { planInfo: {} },
    { planInfo: { billingCycleEnd: 1799663944766 } },
    { planInfo: { billingCycleEnd: "9" } },
    { planInfo: { billingCycleEnd: "99999999999999" } },
    { planInfo: { billingCycleEnd: "1e12" } },
  ])
    expect(parseGrokPlanInfo(bad)).toBeNull();
  expect(grokSessionToken({ "cursor::session": { key: "has space" } })).toBeNull();
  expect(grokSessionToken({ "cursor::session": { key: "fake-session" } })).toBe("fake-session");
});

it("uses the proxy the account's CLI environment names, minus its no-proxy hosts", () => {
  expect(proxyFor({ HTTPS_PROXY: "http://127.0.0.1:3128" }, GROK_SUBSCRIPTIONS_URL)).toBe("http://127.0.0.1:3128");
  expect(proxyFor({ HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "grok.com" }, GROK_SUBSCRIPTIONS_URL)).toBeNull();
  expect(proxyFor({}, CODEX_SUBSCRIPTION_URL)).toBeNull();
});
