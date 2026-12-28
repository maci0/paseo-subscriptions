import { describe, expect, it } from "vitest";
import {
  capitalizeFirst,
  capText,
  firstGrapheme,
  fold,
  hasControlCharacter,
  hasLoneSurrogate,
  keyHint,
  listOf,
  lowerFirst,
  truncate,
  truncateTail,
  wellFormed,
} from "./text";

const NFC_ZOE = "zo\u00eb@example.com";
const NFD_ZOE = "zoe\u0308@example.com";
const WOMAN_TECH = "\u{1f469}\u200d\u{1f4bb}";
const FLAG = "\u{1f1fa}\u{1f1f8}";

describe("fold", () => {
  it("treats NFC and NFD spellings as the same text", () => {
    expect(fold(NFC_ZOE)).toBe(fold(NFD_ZOE));
  });

  it("folds İ to i plus combining dot, so it matches the NFD spelling", () => {
    expect(fold("\u0130@EXAMPLE.COM")).toBe("i\u0307@example.com");
    expect(fold("\u0130@EXAMPLE.COM")).toBe(fold("i\u0307@example.com"));
  });

  it("keeps ß distinct from ss", () => {
    expect(fold("stra\u00dfe@example.com")).not.toBe(fold("STRASSE@example.com"));
  });

  it("drops a leading BOM or zero-width space pasted with the identity", () => {
    expect(fold("\ufeffzoe@example.com")).toBe("zoe@example.com");
    expect(fold("\u200bzoe@example.com")).toBe("zoe@example.com");
    expect(fold("\ufeff\u200bzoe@example.com")).toBe("zoe@example.com");
    expect(fold("\u200b\u200bzoe@example.com")).toBe("zoe@example.com");
    expect(fold("zo\u200be@example.com")).not.toBe("zoe@example.com");
  });
});

describe("keyHint", () => {
  it("falls back to the last code point when the final grapheme exceeds four code units", () => {
    expect(keyHint("sk-12345678\u{1f468}\u200d\u{1f469}\u200d\u{1f467}")).toBe("\u{1f467}");
    expect(keyHint("sk-live-1234567890abcd")).toBe("abcd");
    expect(keyHint("sk-short")).toBe("");
    // A lone surrogate at the tail is dropped, never shown as half of a pair.
    expect(keyHint("sk-1234567890ab\ud83d")).toBe("0ab");
    expect(hasLoneSurrogate(keyHint("sk-1234567890ab\ud83d"))).toBe(false);
  });

  it("hints the NFC and NFD spellings of one key alike", () => {
    expect(keyHint("sk-caf\u00e9-caf\u00e9-caf\u00e9")).toBe(keyHint("sk-cafe\u0301-cafe\u0301-cafe\u0301"));
    expect(keyHint("sk-caf\u00e9-caf\u00e9-caf\u00e9")).toBe("caf\u00e9");
    // 11 code units only as NFD; its NFC twin is 10, under the floor, so neither hints.
    expect(keyHint("cafe\u0301cafe\u0301c")).toBe("");
    expect(keyHint("caf\u00e9caf\u00e9c")).toBe("");
  });
});

describe("truncate", () => {
  it("never splits a surrogate pair, combining sequence, ZWJ emoji, or flag", () => {
    expect(truncate("\u{1f600}".repeat(10), 5)).toBe("\u{1f600}".repeat(2));
    expect(truncate("e\u0301".repeat(10), 5)).toBe("e\u0301e\u0301");
    const zwj = truncate(WOMAN_TECH.repeat(10), 17);
    expect(zwj).toBe(WOMAN_TECH.repeat(3));
    expect(truncate(FLAG.repeat(10), 5)).toBe(FLAG.repeat(1));
    expect(truncate(FLAG.repeat(10), 7)).toBe(FLAG.repeat(1));
    expect(truncate(FLAG.repeat(10), 8)).toBe(FLAG.repeat(2));
  });

  it("returns short text unchanged", () => {
    expect(truncate("caf\u00e9", 18)).toBe("caf\u00e9");
    expect(truncate("abc", 0)).toBe("");
  });
});

describe("truncateTail", () => {
  it("starts at a grapheme boundary, never with a lone low surrogate", () => {
    const text = `a\u{1f600}${"y".repeat(16383)}`;
    const tail = truncateTail(text, 16384);
    expect(tail).toBe("y".repeat(16383));
  });

  it("keeps combining sequences whole at the cut", () => {
    const tail = truncateTail("e\u0301".repeat(20000), 16384);
    expect(tail.startsWith("e\u0301")).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(16384);
  });

  it("never returns a lone surrogate when the cut lands inside the last grapheme", () => {
    expect(truncateTail("\u{1f600}".repeat(10), 1)).toBe("");
    expect(truncateTail("\u{1f600}".repeat(10), 3)).toBe("\u{1f600}");
  });
});

describe("hasControlCharacter", () => {
  it("flags C0 controls and DEL, not ordinary text", () => {
    expect(hasControlCharacter("a\u0000b")).toBe(true);
    expect(hasControlCharacter("a\tb")).toBe(true);
    expect(hasControlCharacter("a\u001fb")).toBe(true);
    expect(hasControlCharacter("a\u007fb")).toBe(true);
    expect(hasControlCharacter("plain label \u00e9")).toBe(false);
    expect(hasControlCharacter("")).toBe(false);
  });

  it("flags invisible format characters and C1 controls", () => {
    expect(hasControlCharacter("a\u200bb")).toBe(true); // zero-width space
    expect(hasControlCharacter("a\ufeffb")).toBe(true); // BOM
    expect(hasControlCharacter("a\u202eb")).toBe(true); // bidi override
    expect(hasControlCharacter("a\u2060b")).toBe(true); // word joiner
    expect(hasControlCharacter("a\u0085b")).toBe(true); // NEL
    expect(hasControlCharacter("a\u00adb")).toBe(true); // soft hyphen
  });

  it("lets ZWJ/ZWNJ through, since they join letters and emoji", () => {
    expect(hasControlCharacter("a\u200db")).toBe(false);
    expect(hasControlCharacter("a\u200cb")).toBe(false);
    expect(hasControlCharacter(`plain ${WOMAN_TECH} label`)).toBe(false);
  });
});

describe("capitalizeFirst / lowerFirst", () => {
  it("keep combining marks with the first letter, not behind it", () => {
    expect(capitalizeFirst("e\u0301lite")).toBe("\u00c9lite");
    expect(lowerFirst("E\u0301lite")).toBe("\u00e9lite");
  });

  it("keep a ZWJ emoji whole and leave empty text empty", () => {
    expect(firstGrapheme(`${WOMAN_TECH} dev`)).toBe(WOMAN_TECH);
    expect(capitalizeFirst(`${WOMAN_TECH} dev`)).toBe(`${WOMAN_TECH} dev`);
    expect(capitalizeFirst("")).toBe("");
    expect(lowerFirst("")).toBe("");
  });
});

describe("capText", () => {
  it("normalizes to NFC before capping", () => {
    expect(capText("cafe\u0301".repeat(20), 40)).toBe("caf\u00e9".repeat(10));
  });
});

describe("hasLoneSurrogate / wellFormed", () => {
  it("flags unpaired halves, passes real pairs", () => {
    expect(hasLoneSurrogate("a\ud800b")).toBe(true);
    expect(hasLoneSurrogate("a\udc00b")).toBe(true);
    expect(hasLoneSurrogate("\u{1f600}")).toBe(false);
    expect(hasLoneSurrogate("plain")).toBe(false);
    expect(wellFormed("a\ud800b\u{1f600}c")).toBe("ab\u{1f600}c");
    expect(wellFormed("plain \u{1f600}")).toBe("plain \u{1f600}");
  });

  it("capText never emits a lone surrogate from lone-surrogate source text", () => {
    expect(hasLoneSurrogate(capText("a\ud800bcdef", 3))).toBe(false);
    expect(capText("\ud800abc", 1)).toBe("");
  });
});

it("lists names in a sentence", () => {
  expect(listOf([])).toBe("");
  expect(listOf(["Work"])).toBe("Work");
  expect(listOf(["Work", "Home"])).toBe("Work and Home");
  expect(listOf(["Work", "Home", "Studio"])).toBe("Work, Home and Studio");
});
