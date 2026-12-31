import { describe, expect, it, vi } from "vitest";
import {
  chunkTextForOutbound,
  chunkTextRanges,
  findCodeRegions,
  isInsideCode,
  sanitizeAssistantVisibleText,
  sanitizeAssistantVisibleTextWithProfile,
  type CodeRegion,
} from "./text-chunking.js";

it("accepts positional plugin ranges while retaining discovered block metadata", () => {
  const ranges: CodeRegion[] = [{ start: 1, end: 5 }];
  expect([0, 1, 4, 5].map((offset) => isInsideCode(offset, ranges))).toEqual([
    false,
    true,
    true,
    false,
  ]);
  const blockKinds: boolean[] = findCodeRegions("`inline`\n\n    indented\n").map(
    (region) => region.block,
  );
  expect(blockKinds).toEqual([false, true]);
});

describe("chunkTextForOutbound", () => {
  it("normalizes positive fractional limits across outbound modes", () => {
    expect(chunkTextForOutbound("abc", 0.5)).toEqual(["a", "b", "c"]);
    expect(chunkTextForOutbound("abc", 0.5, { preserveWhitespace: true })).toEqual(["a", "b", "c"]);
    expect(chunkTextForOutbound("😀😀", 0.5)).toEqual(["😀", "😀"]);
    expect(chunkTextForOutbound("😀😀", 0.5, { preserveWhitespace: true })).toEqual(["😀", "😀"]);
  });

  it("skips the space search when a newline advances the chunk", () => {
    const text = "alpha\nbeta gamma";
    using search = vi.spyOn(String.prototype, "lastIndexOf");
    const chunks = chunkTextForOutbound(text, 11);
    expect(search).not.toHaveBeenCalledWith(" ");
    expect(chunks).toEqual(["alpha", "beta gamma"]);
    expect(chunkTextForOutbound(text, 8)).toEqual(["alpha", "beta", "gamma"]);
    expect(chunkTextForOutbound("\nbeta gamma", 8)).toEqual(["\nbeta", "gamma"]);
  });
});

describe("chunkTextRanges", () => {
  it("returns contiguous hard ranges without dropping whitespace", () => {
    const text = "alpha  beta\n\ngamma delta";
    const ranges = chunkTextRanges(text, { limit: 12, mode: "hard" });

    expect(ranges).toEqual([
      { start: 0, end: 12 },
      { start: 12, end: 24 },
    ]);
    expect(ranges.map(({ start, end }) => text.slice(start, end))).toEqual([
      "alpha  beta\n",
      "\ngamma delta",
    ]);
  });
});

describe("sanitizeAssistantVisibleText MiniMax compatibility", () => {
  it("preserves prose after a self-closing MiniMax invocation in profile mode", () => {
    const input =
      'Ready.\n<minimax:tool_call><invoke name="read" />The report is ready.<invoke name="exec">ls</invoke></minimax:tool_call>\nDone.';
    const expected = "Ready.\nThe report is ready.\nDone.";

    expect(sanitizeAssistantVisibleText(input)).toBe(expected);
    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe(expected);
    expect(sanitizeAssistantVisibleTextWithProfile(input, "final-answer-delivery")).toBe(expected);
  });

  it.each([
    [
      "inline code",
      'Use `<minimax:tool_call><invoke name="read" />The report is ready.</minimax:tool_call>`.',
    ],
    [
      "a fenced code block",
      '```xml\n<minimax:tool_call><invoke name="read" />The report is ready.</minimax:tool_call>\n```',
    ],
  ])("keeps literal MiniMax markup in %s unchanged", (_name, input) => {
    expect(sanitizeAssistantVisibleText(input)).toBe(input);
    expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe(input);
    expect(sanitizeAssistantVisibleTextWithProfile(input, "final-answer-delivery")).toBe(input);
  });

  it("keeps ordinary plugin-visible invocation examples unchanged", () => {
    const inputs = [
      'Invocation example: <invoke name="read">example</invoke>.',
      'Use `<invoke name="read" />` as a syntax example.',
    ];
    for (const input of inputs) {
      expect(sanitizeAssistantVisibleText(input)).toBe(input);
      expect(sanitizeAssistantVisibleTextWithProfile(input, "delivery")).toBe(input);
    }
  });
});
