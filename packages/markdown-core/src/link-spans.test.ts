import { fromMarkdown } from "mdast-util-from-markdown";
import { expect, it, vi } from "vitest";
import { findMarkdownLinkSourceSpans } from "./link-spans.js";

vi.mock("mdast-util-from-markdown", { spy: true });

it("skips parsing bare text but keeps bracket links and angle autolinks", () => {
  expect(findMarkdownLinkSourceSpans("plain https://example.org &lt;tag&gt; &#91;label]")).toEqual(
    [],
  );
  expect(fromMarkdown).not.toHaveBeenCalled();

  expect(findMarkdownLinkSourceSpans("x [a](b)")).toEqual([[2, 8]]);
  expect(findMarkdownLinkSourceSpans("x <https://example.org>")).toEqual([[2, 23]]);
  expect(fromMarkdown).toHaveBeenCalledTimes(2);
});
