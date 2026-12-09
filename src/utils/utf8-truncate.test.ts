import { describe, expect, it, vi } from "vitest";
import { truncateUtf8Prefix, truncateUtf8Suffix } from "./utf8-truncate.js";

describe("UTF-8 byte truncation", () => {
  it.each([
    { value: "abcé", maxBytes: 4, expected: "abc" },
    { value: "abc✓", maxBytes: 5, expected: "abc" },
    { value: "abc😀", maxBytes: 6, expected: "abc" },
    { value: "abc😀", maxBytes: 4, expected: "abc" },
    { value: "😀", maxBytes: 4, expected: "😀" },
  ])("keeps a valid prefix for $value at $maxBytes bytes", ({ value, maxBytes, expected }) => {
    const result = truncateUtf8Prefix(value, maxBytes);

    expect(result).toBe(expected);
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(maxBytes);
    expect(result).not.toContain("�");
  });

  it.each([
    { value: "éabc", maxBytes: 4, expected: "abc" },
    { value: "✓abc", maxBytes: 5, expected: "abc" },
    { value: "😀abc", maxBytes: 6, expected: "abc" },
    { value: "😀", maxBytes: 4, expected: "😀" },
  ])("keeps a valid suffix for $value at $maxBytes bytes", ({ value, maxBytes, expected }) => {
    const result = truncateUtf8Suffix(value, maxBytes);

    expect(result).toBe(expected);
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(maxBytes);
    expect(result).not.toContain("�");
  });

  it.each([
    { side: "prefix", truncate: truncateUtf8Prefix, expected: "abc" },
    { side: "suffix", truncate: truncateUtf8Suffix, expected: "xyz" },
  ])("bounds encoding work for the $side of a long string", ({ truncate, expected }) => {
    const limit = 4;
    const input = `abc😀${"x".repeat(1_000)}😀xyz`;
    const operations = [
      vi.spyOn(Buffer, "from"),
      vi.spyOn(Buffer, "byteLength"),
      vi.spyOn(TextEncoder.prototype, "encode"),
    ];
    try {
      const result = truncate(input, limit);
      const inputUnits = operations.map(({ mock }) =>
        mock.calls.reduce(
          (sum, [value]) => sum + (typeof value === "string" ? value.length : 0),
          0,
        ),
      );
      expect(result).toBe(expected);
      expect(Math.max(...inputUnits)).toBeLessThanOrEqual(limit + 1);
    } finally {
      for (const operation of operations) {
        operation.mockRestore();
      }
    }
  });

  it("returns an empty string for a non-positive limit", () => {
    expect(truncateUtf8Prefix("value", 0)).toBe("");
    expect(truncateUtf8Suffix("value", -1)).toBe("");
  });

  it.each([
    { value: "abc😀", maxBytes: 4.5, prefix: "abc�", suffix: "c😀" },
    { value: "\ud800x", maxBytes: 4, prefix: "\ud800x", suffix: "\ud800x" },
    { value: "\ud800x", maxBytes: 3, prefix: "�", suffix: "x" },
    { value: "\ud800x", maxBytes: Number.NaN, prefix: "", suffix: "�x" },
    { value: "\udc00", maxBytes: Infinity, prefix: "\udc00", suffix: "\udc00" },
    { value: "aj", maxBytes: 2 ** -52, prefix: "", suffix: "j" },
    { value: "éj", maxBytes: 2 ** -52, prefix: "", suffix: "" },
    { value: "abcdefghij", maxBytes: 1 + 2 ** -51, prefix: "a", suffix: "j" },
  ])(
    "preserves conversion and fractional limits for $value at $maxBytes bytes",
    ({ value, maxBytes, prefix, suffix }) => {
      expect(truncateUtf8Prefix(value, maxBytes)).toBe(prefix);
      expect(truncateUtf8Suffix(value, maxBytes)).toBe(suffix);
    },
  );
});
