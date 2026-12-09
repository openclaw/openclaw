import {
  normalizeBoundedOptionalString,
  normalizeFastMode,
  normalizeOptionalStringifiedId,
  normalizeOptionalThreadValue,
  normalizeStringifiedEntries,
  readNonBlankString,
  readNonEmptyStringPreservingWhitespace,
} from "@openclaw/normalization-core/string-coerce";
import { describe, expect, it } from "vitest";

describe("normalization-core/string-coerce", () => {
  it.each([
    [" Ultrafast ", "ultrafast"],
    [" Ultra ", "ultrafast"],
    ["ultra-fast", undefined],
    ["fast", true],
    ["off", false],
    ["auto", "auto"],
    ["unknown-speed", undefined],
  ])("normalizes speed preference %s without collapsing Ultrafast", (input, expected) => {
    expect(normalizeFastMode(input)).toBe(expected);
  });

  it.each([
    [7.9, 7, "7"],
    [1e21, 1e21, "1e+21"],
    [-7.9, -7, "-7"],
    [-0.5, -0, "0"],
    [0, 0, "0"],
    [" 007.90 ", "007.90", "007.90"],
    [" -0 ", "-0", "-0"],
    [" topic-42 ", "topic-42", "topic-42"],
    ["   ", undefined, undefined],
    [Number.POSITIVE_INFINITY, undefined, undefined],
    [Number.NEGATIVE_INFINITY, undefined, undefined],
    [Number.NaN, undefined, undefined],
    [true, undefined, undefined],
    [7n, undefined, undefined],
  ] as const)(
    "normalizes thread ID %s for routing and string output",
    (input, threadId, stringId) => {
      expect(normalizeOptionalThreadValue(input)).toBe(threadId);
      expect(normalizeOptionalStringifiedId(input)).toBe(stringId);
    },
  );

  it("normalizes primitive stringified entries", () => {
    expect(normalizeStringifiedEntries([" a ", 42, true, 0n, "", "  ", null, {}])).toEqual([
      "a",
      "42",
      "true",
      "0",
    ]);
    expect(normalizeStringifiedEntries(undefined)).toEqual([]);
  });

  it.each([
    { value: " value ", maxLength: 5, expected: "value" },
    { value: " 😀 ", maxLength: 2, expected: "😀" },
    { value: "😀", maxLength: 1, expected: undefined },
    { value: " value ", maxLength: 4, expected: undefined },
    { value: "   ", maxLength: 3, expected: undefined },
    { value: 42, maxLength: 2, expected: undefined },
    { value: "value", maxLength: -1, expected: undefined },
    { value: "value", maxLength: 1.5, expected: undefined },
  ])("normalizes bounded optional strings", ({ value, maxLength, expected }) => {
    expect(normalizeBoundedOptionalString(value, maxLength)).toBe(expected);
  });

  it("distinguishes non-blank and non-empty whitespace-preserving reads", () => {
    expect(readNonBlankString(" value ")).toBe(" value ");
    expect(readNonBlankString("   ")).toBeUndefined();
    expect(readNonEmptyStringPreservingWhitespace("   ")).toBe("   ");
    expect(readNonEmptyStringPreservingWhitespace("")).toBeUndefined();
    expect(readNonEmptyStringPreservingWhitespace(null)).toBeUndefined();
  });
});
