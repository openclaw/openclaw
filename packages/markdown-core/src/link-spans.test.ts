import { fromMarkdown } from "mdast-util-from-markdown";
import { expect, it, vi } from "vitest";
import { findMarkdownFileLinkSpans, findMarkdownLinkSourceSpans } from "./link-spans.js";

vi.mock("mdast-util-from-markdown", { spy: true });

it("skips parsing bare text but keeps bracket links and angle autolinks", () => {
  expect(findMarkdownLinkSourceSpans("plain https://example.org &lt;tag&gt; &#91;label]")).toEqual(
    [],
  );
  expect(findMarkdownFileLinkSpans("plain file:///a and sandbox:/b")).toEqual([]);
  expect(fromMarkdown).not.toHaveBeenCalled();

  expect(findMarkdownLinkSourceSpans("x [a](b)")).toEqual([[2, 8]]);
  expect(findMarkdownLinkSourceSpans("x <https://example.org>")).toEqual([[2, 23]]);
  expect(findMarkdownFileLinkSpans("x [a](sandbox:/b)")).toEqual([
    { start: 2, end: 17, destination: "file:///b" },
  ]);
  expect(findMarkdownFileLinkSpans("x <file:///a>")).toEqual([
    { start: 2, end: 13, destination: "file:///a" },
  ]);
  expect(fromMarkdown).toHaveBeenCalledTimes(4);
});
