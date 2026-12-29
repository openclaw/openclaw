import { fromMarkdown } from "mdast-util-from-markdown";
import { parse } from "micromark";
import { describe, expect, it, vi } from "vitest";
import { findMarkdownCodeRegions } from "./markdown-code-regions.js";
import { findMarkdownCodeRegions as findTreeCodeRegions } from "./reasoning-tags.js";

vi.mock("mdast-util-from-markdown", { spy: true });
vi.mock("micromark", { spy: true });

describe("range-only Markdown ownership", () => {
  it("skips short tilde runs but parses a three-tilde fence", () => {
    vi.mocked(parse).mockClear();
    expect(findMarkdownCodeRegions("~/report.csv ~~old~~")).toEqual([]);
    expect(parse).not.toHaveBeenCalled();

    expect(findMarkdownCodeRegions("~~~\nx\n~~~", { includeFenceBounds: true })).toEqual([
      { start: 0, end: 9, block: true, fence: { openEnd: 3, closeStart: 6 } },
    ]);
    expect(parse).toHaveBeenCalledTimes(1);

    vi.mocked(fromMarkdown).mockClear();
    expect(findTreeCodeRegions("~/report.csv ~~old~~")).toEqual([]);
    expect(fromMarkdown).not.toHaveBeenCalled();
    expect(findTreeCodeRegions("~~~\nx\n~~~")).toEqual([{ start: 0, end: 9, block: true }]);
    expect(fromMarkdown).toHaveBeenCalledTimes(1);
  });

  it("protects link text and unresolved image text, but not resolved image alt text", () => {
    const text = "`shown` ![`alt`](/image) [`linked`](/link) ![`pending`][id]";
    expect(findMarkdownCodeRegions(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      "`shown`",
      "`linked`",
      "`pending`",
    ]);
    expect(
      findMarkdownCodeRegions(text + "\n\n[id]: /image").map(({ start, end }) =>
        text.slice(start, end),
      ),
    ).toEqual(["`shown`", "`linked`"]);
  });

  it("can include resolved image description code without changing the default", () => {
    const text = "`shown` ![`alt`](/image) [`linked`](/link) ![`ref`][id]\n\n[id]: /image";
    const options = { includeImageDescriptionCode: true };
    expect(
      findMarkdownCodeRegions(text, options).map(({ start, end }) => text.slice(start, end)),
    ).toEqual(["`shown`", "`alt`", "`linked`", "`ref`"]);
    expect(findMarkdownCodeRegions(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      "`shown`",
      "`linked`",
    ]);
  });

  it("can include link resource regions without changing the default", () => {
    const text = '[a]($x) <https://example.test/$y>\n\n[id]: /i "$z"';
    const options = { includeLinkResourceRegions: true };
    expect(
      findMarkdownCodeRegions(text, options).map(({ start, end }) => text.slice(start, end)),
    ).toEqual(["($x)", "<https://example.test/$y>", '[id]: /i "$z"']);
    expect(findMarkdownCodeRegions(text)).toEqual([]);
  });

  it("can prevent a backtick from opening inline code without preventing a close", () => {
    const text = "a`b\r\nUse `example\r\nc`d";
    const options = { ignoreInlineCode: (start: number) => start === text.indexOf("`") };
    const spans = findMarkdownCodeRegions(text, options);
    expect(spans.map(({ start, end }) => text.slice(start, end))).toEqual(["`example\r\nc`"]);
    expect(findMarkdownCodeRegions(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      "`b\r\nUse `",
    ]);
  });

  it("retains exact raw offsets through partially expanded container tabs", () => {
    expect(findMarkdownCodeRegions(">\t\t`code`\n>\tmore")).toEqual([
      { start: 2, end: 9, block: true },
    ]);
  });

  it("keeps original CRLF offsets across inline code in a quote", () => {
    const text = "> `code\r\n> more`\r\n";
    expect(findMarkdownCodeRegions(text)).toEqual([{ start: 2, end: 16, block: false }]);
  });

  it("retains the canonical iterative grammar for deeply nested quotes", () => {
    const text = "> ".repeat(10_000) + "`<think>x</think>`";
    expect(findMarkdownCodeRegions(text)).toEqual([{ start: 20_000, end: 20_018, block: false }]);
  });

  it.each([
    "> ```xml\n> <internal>literal</internal>\n> ",
    "- item\n\n      <parameter>literal</parameter>\n\n      ",
    "| a | b |\n| - | - |\n| `a\\|b` | y |",
    '![a `<|assistant|>`][id]\n\n[id]: /image "title" x',
    '[a](/link "title `<internal>literal</internal>`")',
  ])("matches full ownership at every prefix: %j", (text) => {
    for (let end = 0; end <= text.length; end++) {
      const prefix = text.slice(0, end);
      expect(findMarkdownCodeRegions(prefix)).toEqual(findTreeCodeRegions(prefix));
    }
  });
});
