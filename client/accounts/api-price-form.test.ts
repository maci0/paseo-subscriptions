import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", TextInput: "TextInput", useToast: () => ({}) }));
vi.mock("../ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui")>()),
  useText: () => new Proxy({}, { get: () => ({}) }),
}));

import type { AccountView } from "../../shared/model";
import { billingLine, editedPrices, fromPriceRows, toPriceRows } from "./api-price-form";
import { billingNote } from "./form";

const row = (model: string) => ({ id: 0, model, input: "1", cachedInput: "", output: "2" });
const price = { input: 1, cachedInput: null, cacheWrite: null, output: 2 };

describe("fromPriceRows", () => {
  it("NFC-normalizes model keys so NFD and NFC spellings are the same key", () => {
    expect(fromPriceRows([row("cafe\u0301")])).toEqual({ "caf\u00e9": price });
    expect(editedPrices([row("cafe\u0301")], { "caf\u00e9": price })).toBeUndefined();
  });

  it("refuses hex, scientific and over-cap rates instead of reading them through Number", () => {
    const priced = (input: string) => fromPriceRows([{ ...row("m"), input }]);
    // `Number("0x10")` is 16 and `Number("1e3")` is 1000: a pasted rate must not change meaning.
    expect(priced("0x10")).toBeTypeOf("string");
    expect(priced("1e3")).toBeTypeOf("string");
    expect(priced("0b101")).toBeTypeOf("string");
    // Above the server schema's 1e9 cap the save would fail at the RPC instead of here.
    expect(priced("1000000000")).toMatchObject({ m: { input: 1e9 } });
    expect(priced("1000000001")).toBeTypeOf("string");
    expect(priced("2e9")).toBeTypeOf("string");
    expect(priced(".5")).toMatchObject({ m: { input: 0.5 } });
    expect(priced("5.")).toBeTypeOf("string");
  });

  it("asks for a model name when only prices are typed, and leaves an untouched row out", () => {
    expect(fromPriceRows([row("")])).toBe("Name the model each price is for.");
    expect(fromPriceRows([row("  ")])).toBeTypeOf("string");
    expect(fromPriceRows([{ ...row(""), input: "", output: "" }])).toEqual({});
    const cacheWrite = { ...row(""), input: "", output: "", cacheWrite: "3" };
    expect(fromPriceRows([cacheWrite], true)).toBeTypeOf("string");
  });

  it("refuses two rows for one model instead of keeping the last", () => {
    expect(fromPriceRows([row("m"), { ...row("m"), id: 1, input: "9" }])).toBe("m has two rows of prices. Keep one.");
    expect(fromPriceRows([row("constructor")])).toEqual({ constructor: price });
  });

  it("shows tiny saved rates in plain decimal so they round-trip through the form", () => {
    const tiny = { input: 1e-7, cachedInput: null, cacheWrite: null, output: 2 };
    expect(toPriceRows({ m: tiny })).toEqual([{ id: 0, model: "m", input: "0.0000001", cachedInput: "", output: "2" }]);
    expect(fromPriceRows(toPriceRows({ m: tiny }))).toEqual({ m: tiny });
  });

  it("preserves saved rates that need more than twenty decimal places", () => {
    const saved = { m: { ...price, input: 1.23456789e-20, output: 1e-30 } };
    expect(editedPrices(toPriceRows(saved), saved)).toBeUndefined();
    expect(fromPriceRows(toPriceRows(saved))).toEqual(saved);
  });

  it("refuses a __proto__ model name instead of replacing the prototype", () => {
    const parsed = fromPriceRows([row("__proto__")]);
    if (typeof parsed === "string") throw new Error(parsed);
    expect(parsed).toEqual({});
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});

describe("editedPrices", () => {
  const opened = { changed: price, removed: price, untouched: price };
  const elsewhere = { ...price, input: 9 };
  /** Saved by another client since the form opened: a new price for one model, and another model. */
  const saved = { ...opened, untouched: elsewhere, added: price };

  it("changes only the models edited here in what's saved by now", () => {
    const rows = [{ ...row("changed"), input: "3" }, row("untouched"), row("new")];
    expect(editedPrices(rows, opened, saved)).toEqual({
      changed: { ...price, input: 3 },
      untouched: elsewhere,
      added: price,
      new: price,
    });
  });

  it("is undefined without an edit, whatever was saved elsewhere", () => {
    expect(editedPrices(toPriceRows(opened), opened, saved)).toBeUndefined();
  });

  it("names what to fix, and removes a model called like an object's own property", () => {
    expect(editedPrices([row("")], opened, saved)).toBe("Name the model each price is for.");
    expect(editedPrices([], { constructor: price }, { constructor: price })).toEqual({});
  });
});

describe("how a paid account says it's used", () => {
  const bedrock = { family: "claude", auth: "api", bedrock: {} } as AccountView;
  const gateway = { family: "claude", auth: "api", api: { baseUrl: "https://gateway.example.com" } } as AccountView;

  it("shortens to whether it stands in by itself, and says when once the card is open", () => {
    expect(billingLine("token", bedrock, true, false)).toBe("Billed per token · fallback on");
    expect(billingLine("token", bedrock, false, false)).toBe("Billed per token · fallback off");
    expect(billingLine("use", gateway, true, false)).toBe("Billed per use · manual only");
    expect(billingLine("token", bedrock, true, true)).toMatch(/when every Claude subscription account is out, as the/);
    expect(billingLine("token", bedrock, false, true)).not.toContain("subscription");
    expect(billingLine("use", gateway, true, true)).not.toContain("subscription");
  });

  it("names the family an account may stand in for on its form, or that it never moves agents", () => {
    expect(billingNote("token", "ChatGPT")).toContain("only when every ChatGPT subscription account is out");
    expect(billingNote("use", false)).toContain("never moves agents onto it by itself");
  });
});
