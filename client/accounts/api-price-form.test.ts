import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ TextInput: "TextInput" }));
vi.mock("../ui", () => ({
  RADIUS: { field: 6, control: 8, card: 12, pill: 999 },
  useText: () => new Proxy({}, { get: () => ({}) }),
}));

import { fromPriceRows, priceRowsChanged, toPriceRows } from "./api-price-form";

const row = (model: string) => ({ id: 0, model, input: "1", cachedInput: "", output: "2" });
const price = { input: 1, cachedInput: null, cacheWrite: null, output: 2 };

describe("fromPriceRows", () => {
  it("NFC-normalizes model keys so NFD and NFC spellings are the same key", () => {
    expect(fromPriceRows([row("cafe\u0301")])).toEqual({ "caf\u00e9": price });
    expect(priceRowsChanged([row("cafe\u0301")], { "caf\u00e9": price })).toBe(false);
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

  it("shows tiny saved rates in plain decimal so they round-trip through the form", () => {
    const tiny = { input: 1e-7, cachedInput: null, cacheWrite: null, output: 2 };
    expect(toPriceRows({ m: tiny })).toEqual([{ id: 0, model: "m", input: "0.0000001", cachedInput: "", output: "2" }]);
    expect(fromPriceRows(toPriceRows({ m: tiny }))).toEqual({ m: tiny });
  });

  it("preserves saved rates that need more than twenty decimal places", () => {
    const saved = { m: { ...price, input: 1.23456789e-20, output: 1e-30 } };
    expect(priceRowsChanged(toPriceRows(saved), saved)).toBe(false);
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
