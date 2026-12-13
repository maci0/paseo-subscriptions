import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("../ui", () => ({
  RADIUS: { field: 6, control: 8, card: 12, pill: 999 },
  useText: () => new Proxy({}, { get: () => ({}) }),
}));

import { fromPriceRows, priceRowsChanged } from "./api-price-form";

const row = (model: string) => ({ id: 0, model, input: "1", cachedInput: "", output: "2" });
const price = { input: 1, cachedInput: null, cacheWrite: null, output: 2 };

describe("fromPriceRows", () => {
  it("NFC-normalizes model keys so NFD and NFC spellings are the same key", () => {
    expect(fromPriceRows([row("cafe\u0301")])).toEqual({ "caf\u00e9": price });
    expect(priceRowsChanged([row("cafe\u0301")], { "caf\u00e9": price })).toBe(false);
  });

  it("refuses a __proto__ model name instead of replacing the prototype", () => {
    const parsed = fromPriceRows([row("__proto__")]);
    if (typeof parsed === "string") throw new Error(parsed);
    expect(parsed).toEqual({});
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});
