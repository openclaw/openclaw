import { fromMarkdown } from "mdast-util-from-markdown";
import { expect, it, vi } from "vitest";
import { findMarkdownLinkRegions, findMarkdownLinkSourceSpans } from "./link-spans.js";

vi.mock("mdast-util-from-markdown", { spy: true });

it("skips plain text and checklists but keeps links, references and autolinks", () => {
  expect(findMarkdownLinkSourceSpans("plain https://example.org &lt;tag&gt; &#91;label]")).toEqual(
    [],
  );
  expect(findMarkdownLinkSourceSpans("- [x] done\n- [ ] next")).toEqual([]);
  expect(findMarkdownLinkSourceSpans("](/path) ]: text")).toEqual([]);
  expect(findMarkdownLinkSourceSpans("Use <name>")).toEqual([]);
  expect(findMarkdownLinkSourceSpans("<https://example.org")).toEqual([]);
  expect(fromMarkdown).not.toHaveBeenCalled();

  expect(findMarkdownLinkSourceSpans("x [a](b)")).toEqual([[2, 8]]);
  expect(findMarkdownLinkSourceSpans("<a@b>")).toEqual([[0, 5]]);
  expect(findMarkdownLinkSourceSpans("<ab:x>")).toEqual([[0, 6]]);
  expect(findMarkdownLinkSourceSpans("x <https://example.org>")).toEqual([[2, 23]]);
  expect(findMarkdownLinkSourceSpans("[id]\n\n[id]: /url")).toEqual([
    [0, 4],
    [6, 16],
  ]);
  expect(fromMarkdown).toHaveBeenCalledTimes(5);
});

it("keeps outer authored spans and exact nested, autolink and reference destinations", () => {
  const links = ["[![a](image)](url)", "<https://example.org/甲，$cla>", "[ref]", "[ref]: <a b>"];
  const source = links.join("\n\n");
  const { spans, destinations } = findMarkdownLinkRegions(source);
  const text = ([start, end]: [number, number]) => source.slice(start, end);
  expect(spans.map(text)).toEqual(links);
  expect([...destinations].map(text)).toEqual([
    "image",
    "url",
    "https://example.org/甲，$cla",
    "a b",
  ]);
});
