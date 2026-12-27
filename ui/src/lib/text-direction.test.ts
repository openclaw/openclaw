// @vitest-environment node
import { describe, expect, it } from "vitest";
import { detectTextDirection } from "./text-direction.ts";

const CASES: [name: string, text: string | null, expected: "rtl" | "ltr"][] = [
  ["null", null, "ltr"],
  ["empty string", "", "ltr"],
  ["hebrew", "\u05E9\u05DC\u05D5\u05DD \u05E2\u05D5\u05DC\u05DD", "rtl"],
  ["arabic", "\u0645\u0631\u062D\u0628\u0627", "rtl"],
  ["latin", "Hello world", "ltr"],
  ["ASCII numbered list before Hebrew", "1. שלום?", "rtl"],
  ["ASCII year before Arabic", "2026 مرحبا!", "rtl"],
  ["Arabic-Indic digit before Latin", "١ Hello!", "ltr"],
  ["ASCII digits only", "123", "ltr"],
  ["Arabic-Indic digits only", "١٢٣", "rtl"],
  ["RLM after ASCII digits", "123 " + String.fromCodePoint(0x200f) + "Hello", "rtl"],
  ["LRM after Arabic-Indic digits", "١ " + String.fromCodePoint(0x200e) + "שלום", "ltr"],
  ["markdown emphasis before hebrew", "**\u05E9\u05DC\u05D5\u05DD", "rtl"],
  ["markdown heading before arabic", "# \u0645\u0631\u062D\u0628\u0627", "rtl"],
  ["markdown list before latin", "- hello", "ltr"],
  ["RLM overriding latin", "\u200FHello", "rtl"],
  ["RLO overriding latin", "\u202EHello", "rtl"],
  ["RLI and PDI around hebrew", "\u2067\u05E9\u05DC\u05D5\u05DD\u2069", "rtl"],
  ["FSI and PDI around hebrew", "\u2068\u05E9\u05DC\u05D5\u05DD\u2069", "rtl"],
  ["BOM before latin", "\uFEFFHello", "ltr"],
  ["format characters only", "\uFEFF\u200D", "ltr"],
  ["ARABIC NUMBER SIGN before arabic-indic digit", "\u0600\u0663", "rtl"],
  ["ARABIC NUMBER SIGN before ascii digit", "\u06003", "ltr"],
];

describe("detectTextDirection", () => {
  it.each(CASES)("resolves %s", (_name, text, expected) => {
    expect(detectTextDirection(text)).toBe(expected);
  });

  it("steps over every direction-neutral format character to reach the strong letter", () => {
    const HEBREW_LETTER = "\u05E9";
    const EXPLICIT_LTR = new Set(["\u200E", "\u202A", "\u202D", "\u2066"]);
    const offenders: string[] = [];
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
        continue;
      }
      const char = String.fromCodePoint(codePoint);
      if (!/\p{Cf}/u.test(char)) {
        continue;
      }
      const expected = EXPLICIT_LTR.has(char) ? "ltr" : "rtl";
      const actual = detectTextDirection(char + HEBREW_LETTER);
      if (actual !== expected) {
        offenders.push(`U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} -> ${actual}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
