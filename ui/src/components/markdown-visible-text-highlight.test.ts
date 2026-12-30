import { expect, it, vi } from "vitest";
import { markdownHighlightingReady } from "./markdown-code-blocks.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { MARKDOWN_CHAR_LIMIT } from "./markdown.ts";

const options = { fileLinks: true, parseLimit: MARKDOWN_CHAR_LIMIT, sessionLinks: true };
const findOptions = { parseLimit: MARKDOWN_CHAR_LIMIT, streaming: true, assistant: true };

it("searches what the live reply shows while highlighting loads", async () => {
  const source = `Use **blue** now\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${"tail ".repeat(9_000)}`;
  const owner = {};
  const find = () => markdownVisibleTexts(owner, source, findOptions).texts.join("");

  const shown = toStreamingMarkdownParts(source, options, "highlight-pending").join("");
  expect(shown).toContain("**blue**");
  expect(find()).toContain("**blue**");

  await vi.waitFor(() => expect(markdownHighlightingReady()).toBe(true));
  expect(find()).toContain("Use blue now");
});
