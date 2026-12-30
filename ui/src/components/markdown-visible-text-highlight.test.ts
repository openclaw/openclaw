import { expect, it, vi } from "vitest";
import { markdownHighlightingReady } from "./markdown-code-blocks.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { MARKDOWN_CHAR_LIMIT, toSanitizedMarkdownHtml } from "./markdown.ts";

const options = { fileLinks: true, parseLimit: MARKDOWN_CHAR_LIMIT, sessionLinks: true };
const findOptions = { parseLimit: MARKDOWN_CHAR_LIMIT, streaming: true, assistant: true };

it("adds no image actions for relative sources where relative links are off", () => {
  const markdown = "![diagram](media/a.png) [![thumb](media/b.png)](https://example.com/page)";
  const html = toSanitizedMarkdownHtml(markdown, { relativeLinks: false, interactiveImages: true });
  expect(html).not.toContain('href="media/');
  expect(html).not.toContain("data-image-src");
});

it("searches what the live reply shows while highlighting loads", async () => {
  const source = `Use **blue** now\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${"tail ".repeat(9_000)}`;
  const owner = {};
  const find = () => markdownVisibleTexts(owner, source, findOptions).texts.join("");

  const shown = toStreamingMarkdownParts(source, options, "highlight-pending").join("");
  expect(shown).toContain("**blue**");
  expect(find()).toContain("**blue**");

  const short = `Use **blue** now\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\nDone.`;
  const shortOwner = {};
  const formatted = toStreamingMarkdownParts(short, options, "highlight-short").join("");
  expect(formatted).toContain("<strong>blue</strong>");
  expect(markdownVisibleTexts(shortOwner, short, findOptions).texts.join("")).toContain(
    "Use blue now",
  );

  const long = `${"word ".repeat(10_000)}\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\nDone.`;
  const [, tail] = toStreamingMarkdownParts(long, options, "highlight-long");
  expect(tail).toContain("markdown-plain-text-fallback");

  const quoted = `> Use **blue** now\n> \`\`\`ts\n> const a = 1;\n> \`\`\`\n\n${"tail ".repeat(9_000)}`;
  const quotedShown = toStreamingMarkdownParts(quoted, options, "highlight-quoted").join("");
  expect(quotedShown).toContain("**blue**");
  expect(markdownVisibleTexts({}, quoted, findOptions).texts.join("")).toContain("**blue**");

  await vi.waitFor(() => expect(markdownHighlightingReady()).toBe(true));
  expect(find()).toContain("Use blue now");
});
