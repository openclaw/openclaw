import { expect, it, vi } from "vitest";
import { chunkText, chunkTextRanges } from "./chunk-text.js";
import { scanParenAwareBreakpoints } from "./text-breakpoints.js";

it("keeps grapheme boundaries and progress for fractional and NaN limits in each mode", () => {
  const common = [
    { text: "aaaaaaaaaa👨‍👩‍👧‍👦Z", limit: 12, expected: ["aaaaaaaaaa", "👨‍👩‍👧‍👦Z"] },
    { text: "👨‍👩‍👧‍👦", limit: 4, expected: ["👨‍", "👩‍", "👧‍", "👦"] },
    { text: "abc", limit: 0.5, expected: ["a", "b", "c"] },
    { text: "😀😀", limit: 0.5, expected: ["😀", "😀"] },
    { text: "abc", limit: Number.NaN, expected: ["abc"] },
  ];
  for (const mode of ["plain", "hard", "preferred"] as const) {
    const whitespace =
      mode === "hard"
        ? []
        : [
            { text: "\u0600 \u0301abcd", limit: 4, expected: ["\u0600 \u0301a", "bcd"] },
            ...(mode === "preferred"
              ? [
                  { text: "ab \u0301cd", limit: 4, expected: ["ab", " \u0301cd"] },
                  { text: "日本語😀a bcd", limit: 4, expected: ["日本語", "😀a ", "bcd"] },
                  { text: "a\n\nb\nc d", limit: 7, expected: ["a\n\n", "b\nc d"] },
                ]
              : [
                  { text: "ab \u0301cd", limit: 2, expected: ["ab", " \u0301", "cd"] },
                  { text: "ab  \u0301cd", limit: 2, expected: ["ab", " \u0301", "cd"] },
                ]),
          ];
    for (const { text, limit, expected } of [...common, ...whitespace]) {
      const chunks =
        mode === "plain"
          ? chunkText(text, limit)
          : chunkTextRanges(text, { limit, mode }).map(({ start, end }) => text.slice(start, end));
      expect(chunks, `${mode}: ${text}`).toEqual(expected);
    }
  }
});

it("keeps whitespace that belongs to a cluster split by an oversized-cluster cut", () => {
  expect(chunkText("\r\nx", 1)).toEqual(["\r", "\n", "x"]);
  expect(chunkText("\u0600 x", 1)).toEqual(["\u0600", " ", "x"]);
});

it("keeps later whole flags and joins aligned to the source after a partial cut", () => {
  const flags = "\u0600".repeat(3) + "🇯🇵🇫🇷ab";
  const family = "👩‍👩‍👧‍👦".repeat(2) + "!";
  for (const [text, ends] of [
    [flags, [5, 7, 12, 13]],
    [family, [5, 9, 11, 16, 20, 23]],
  ] as const) {
    expect(chunkTextRanges(text, { limit: 5 }).map(({ end }) => end)).toEqual(ends);
  }
});

it("bounds the whitespace search without losing later breaks or source offsets", () => {
  const suffix = " " + "b".repeat(12) + "\tx";
  const text = "zz" + "a".repeat(1024) + suffix;
  const search = vi.spyOn(RegExp.prototype, Symbol.search);
  try {
    const multiline = text + "\nmore words";
    expect(scanParenAwareBreakpoints(multiline, 2, multiline.length).lastNewline).toBe(text.length);
    expect(search).not.toHaveBeenCalled();
    expect(scanParenAwareBreakpoints(text + " ", 2, text.length).lastWhitespace).toBe(
      text.length - 2,
    );
    expect(search.mock.calls).toEqual([[suffix]]);
  } finally {
    search.mockRestore();
  }

  const gap = "zz\t" + "x".repeat(32);
  expect(scanParenAwareBreakpoints(gap, 2, gap.length)).toEqual({
    lastNewline: -1,
    lastWhitespace: 2,
  });
  expect(scanParenAwareBreakpoints("zz\none\ttwo", 2, 10)).toEqual({
    lastNewline: 2,
    lastWhitespace: 6,
  });
});
