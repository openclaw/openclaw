import { describe, expect, it, vi } from "vitest";
import { previewDiscordMarkdown, renderDiscordMarkdown } from "./markdown.js";

describe("renderDiscordMarkdown", () => {
  it("preserves Discord markdown source while normalizing CommonMark underscore bold", () => {
    const input = [
      "~~~ts",
      "const value = `inline`;",
      "~~~",
      "",
      "[docs](https://example.test/a_(b)) <@123> ||spoiler||",
      "> quote",
      "* parent",
      "  1. child",
      String.raw`\*literal\* __bold__`,
    ].join("\n");

    const copies = vi.spyOn(Array.prototype, "toSorted");
    try {
      const rendered = renderDiscordMarkdown(input, "off");
      const copyCount = copies.mock.calls.length;
      expect(rendered).toBe(input.replace("__bold__", "**bold**"));
      expect(copyCount).toBe(0);
    } finally {
      copies.mockRestore();
    }
  });

  it("converts tables only when requested and leaves length enforcement to chunking", () => {
    const table = "| A | B |\n| - | - |\n| x | y |";
    expect(renderDiscordMarkdown(table, "code")).toBe(
      "```\n| A   | B   |\n| --- | --- |\n| x   | y   |\n```",
    );

    const oversized = "x".repeat(2_001);
    expect(renderDiscordMarkdown(oversized, "off")).toBe(oversized);
  });
});

it.each(["off", "code"] as const)("previews a Discord draft in %s table mode", (tableMode) => {
  const draft = {
    text: "__Heading__\n\n| A | B |\n| - | - |\n| x | y |\n\nFinal paragraph.",
  };
  const original = draft.text;
  const limit = 16;
  const split = (text: string, maxLength: number): string[] => {
    const chunks: string[] = [];
    for (let start = 0; start < text.length; start += maxLength) {
      chunks.push(text.slice(start, start + maxLength));
    }
    return chunks;
  };
  const chunker = vi.fn(split);
  const rendered = renderDiscordMarkdown(original, tableMode);
  const preview = previewDiscordMarkdown(draft.text, tableMode, limit, chunker);

  expect(chunker).toHaveBeenCalledExactlyOnceWith(rendered, limit);
  expect(preview).toEqual(split(rendered, limit));
  expect(preview.length).toBeGreaterThan(1);
  expect(draft.text).toBe(original);
});
