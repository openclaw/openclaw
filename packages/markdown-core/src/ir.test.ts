import MarkdownIt, { type Token } from "markdown-it";
import { expect, it, vi } from "vitest";
import { chunkText } from "./chunk-text.js";
import * as htmlTags from "./html-tags.js";
import type { MarkdownIRWithMetadata as IRWithMetadata } from "./ir-metadata.js";
import { applyMarkdownTextEdits, isAutoLinkedMarkdownLink } from "./ir-spans.js";
import {
  appendMarkdownIR,
  chunkMarkdownIR,
  countMarkdownFencedCodeChars,
  markdownToIR as parseMarkdownToIR,
  markdownToIRWithMeta,
  sliceMarkdownIR as sliceParsedMarkdownIR,
  type MarkdownIR,
} from "./ir.js";
import {
  href,
  htmlTag,
  link as makeLink,
  plainIR,
  renderChunks,
  style as makeStyle,
} from "./markdown.test-support.js";
import { renderMarkdownWithMarkers } from "./render.js";
import { installStrictBoundaries } from "./strict-boundaries.js";

const markdownToIR: (...args: Parameters<typeof parseMarkdownToIR>) => IRWithMetadata =
  parseMarkdownToIR;
const sliceMarkdownIR: (...args: Parameters<typeof sliceParsedMarkdownIR>) => IRWithMetadata =
  sliceParsedMarkdownIR;

it("keeps document references and changed options local to each parse", () => {
  const options = { linkify: false };
  const hrefs = (source: string) => markdownToIR(source, options).links.map((span) => span.href);
  expect(hrefs("[ref]: https://example.org/doc\n\n[ref]")).toEqual(["https://example.org/doc"]);
  expect(hrefs("[ref] example.org")).toEqual([]);
  options.linkify = true;
  expect(hrefs("[ref] example.org")).toEqual(["http://example.org"]);
  options.linkify = false;
  expect(hrefs("[ref] example.org")).toEqual([]);
});

it("expands a slice starting inside the first of consecutive surrogate pairs", () => {
  expect(sliceMarkdownIR(markdownToIR("😀🐱"), 1, 4).text).toBe("😀🐱");
});

it("preserves native fractional and non-finite slice index semantics", () => {
  const ir = markdownToIR("[**abcd**](https://example.com)");
  for (const [start, end] of [
    [-1.5, 4],
    [0, -1.5],
    [1.5, 3.9],
    [Number.NaN, 2],
    [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY],
  ] as const) {
    const sliced = sliceMarkdownIR(ir, start, end);
    const expected = ir.text.slice(start, end);
    const length = expected.length;
    expect(sliced).toMatchObject(
      plainIR(expected, [makeStyle(0, length, "bold")], [makeLink(0, length)]),
    );
  }
});

it("aligns linked styles when a negative slice start bisects a surrogate pair", () => {
  const ir = markdownToIR("a[**😀b**](https://example.com)");
  const sliced = sliceMarkdownIR(ir, -2, ir.text.length);
  expect(sliced).toMatchObject(plainIR("😀b", [makeStyle(0, 3, "bold")], [makeLink(0, 3)]));
});

it("keeps transcript annotations and links aligned with the expanded end", () => {
  const ir = markdownToIR("user[Thu 2026-07-02] **A😀B** [C🐱D](https://example.com)", {
    assistantTranscriptRoleHeaders: true,
  });
  const catStart = ir.text.indexOf("🐱");
  const sliced = sliceMarkdownIR(ir, 0, catStart + 1);
  expect(sliced).toMatchObject({
    text: ir.text.slice(0, catStart + 2),
    annotations: ir.annotations,
    styles: ir.styles,
    links: [{ start: ir.links[0]?.start, end: sliced.text.length, href }],
  });
});

it.each<[string, string, MarkdownIR["styles"]]>([
  [
    "<u>under <ins>nested</ins></u> and __bold__",
    "under nested and bold",
    [makeStyle(0, 12, "underline"), makeStyle(17, 21, "bold")],
  ],
  [
    '<div title="<u>">\n**bold**\n<!-- <u> -->\n</div>',
    '<div title="<u>">\nbold\n<!-- <u> -->\n</div>',
    [makeStyle(18, 22, "bold")],
  ],
])("limits HTML underline parsing: %s", (markdown, text, styles) => {
  expect(markdownToIR(markdown, { enableHtmlUnderline: true })).toMatchObject({ text, styles });
});

it("records whether a fenced block owns an explicit closing fence", () => {
  const unclosed = { codeOrigin: "fenced", codeClosed: false };
  for (const [source, expected, firstBlock] of [
    ...["```ts\nunclosed", "```\n    ```", "```\n\t```", "```\n> ```"].map(
      (candidate) => [candidate, unclosed, true] as const,
    ),
    ["```ts", { ...unclosed, start: 0, end: 1 }, true],
    ["- ```\n  code\n  ```", { codeClosed: true, depth: 2 }],
    ["> ```\n> code\n> ```", { codeClosed: true, depth: 2 }],
    ["10. >   ```\n    >   code\n    >   ```", { codeClosed: true, depth: 3 }],
    ["> - > 10. ```\n>   >     code\n>   >     ```", { codeClosed: true, depth: 5 }],
    ["- item\n   ```\n   code\n  ```", { codeClosed: true }],
    [">\t```\n>\tcode\n>\t```", { codeClosed: true, blockquoteDepth: 1 }],
    ["   - ```\n     code", { codeClosed: false }],
  ] as const) {
    const blocks = markdownToIR(source).blocks;
    expect(
      firstBlock ? blocks?.[0] : blocks?.find((block) => block.kind === "code_block"),
    ).toMatchObject(expected);
  }
});

it("records setext headings and thematic breaks without changing rendered bytes", () => {
  const ir = markdownToIR("setext\n---\n\n***", { horizontalRuleText: "" });

  expect(ir.blocks).toMatchObject([
    { kind: "heading", headingOrigin: "setext", headingLevel: 2 },
    { kind: "thematic_break", start: ir.text.length, end: ir.text.length },
  ]);
});

it("retains zero-length blockquote ownership", () => {
  const ir = markdownToIR("> ***", { horizontalRuleText: "" });

  expect(ir.blocks?.find((block) => block.kind === "blockquote")).toMatchObject({
    start: 0,
    end: 0,
    blockquoteDepth: 1,
  });
  const surrounded = markdownToIR("before\n\n>\n\nafter");
  const quote = surrounded.blocks?.find((block) => block.kind === "blockquote");
  expect(quote?.end).toBeGreaterThanOrEqual(quote?.start ?? 0);
  const zeroHeading = markdownToIR("#####", { headingStyle: "rich" });
  expect(sliceMarkdownIR(zeroHeading, 0, zeroHeading.text.length).blocks?.[0]).toMatchObject({
    kind: "heading",
    start: 0,
    end: 0,
  });
  const withText = markdownToIR("text\n#####", { headingStyle: "rich" });
  expect(sliceMarkdownIR(withText, 0, withText.text.length).blocks).toBeUndefined();
});

function expectBalanced(tokens: Token[]) {
  const stack: Token[] = [];
  for (const token of tokens) {
    if (token.nesting === -1) {
      const open = stack.pop();
      expect(token.type).toBe(open?.type.replace(/_open$/u, "_close"));
      expect(token.tag).toBe(open?.tag);
      expect(token.hidden).toBe(open?.hidden);
      expect(token.markup).toBe(open?.markup);
    }
    expect(token.level).toBe(stack.length);
    expect(token.block).toBe(true);
    if (token.nesting === 1) {
      stack.push(token);
    }
  }
  expect(stack).toHaveLength(0);
}

it.each([
  "| A | B |\n|---|---|\noutside\n| x | y |",
  "| A | B |\n|---|---|\n| 1 | 2 |\n||secret||\n| x | y |",
  "| A | B |\n|---|---|\n||secret\ncontinued||",
  "| A | B |\n|---|---|\n`x|y\nz`",
  "| A | B |\n|---|---|\n<b>x|y</b>",
  "- > - inner\n  > outside",
  "- first\noutside\n  ===",
  "3. first\noutside\n1. restarted",
  "- first  \noutside",
  "- first\\\noutside",
  "- first\n  continued",
  "- first\n\n  second\noutside\n- third",
  "- first\noutside\n- third",
  "3) first\noutside\n7) restarted",
  "- > - inner\n  > outside\n  > - next\n- final",
  "- `a\nb`\noutside",
  "- first\n  > inner\n  > inside",
  "| A | B |\n|---|---|\n<b>x|y\nz</b>",
])("emits balanced strict blocks and accurate paragraph spans for %j", (source) => {
  const parse = vi.spyOn(MarkdownIt.prototype, "parse");
  try {
    for (const blockBoundaries of ["tables", "tables-and-lists"] as const) {
      markdownToIRWithMeta(source, {
        blockBoundaries,
        tableMode: "block",
        enableSpoilers: true,
        headingStyle: "rich",
      });
      const result = parse.mock.results.at(-1);
      if (result?.type !== "return") {
        throw new Error("Expected Markdown-it tokens");
      }
      const tokens: Token[] = result.value;
      expectBalanced(tokens);
      for (const [index, token] of tokens.entries()) {
        if (token.type === "paragraph_open") {
          const inline = tokens[index + 1];
          expect(inline?.type).toBe("inline");
          expect(inline?.map).toEqual(token.map);
          expect(inline?.content).not.toBe("");
          expect(inline?.content.split("\n")).toHaveLength(
            (token.map?.[1] ?? 0) - (token.map?.[0] ?? 0),
          );
          expect(tokens[index + 2]?.type).toBe("paragraph_close");
        }
      }
    }
  } finally {
    parse.mockRestore();
  }
});

it("consumes outdent positions before reusing the same Markdown-it environment", () => {
  const md = new MarkdownIt();
  installStrictBoundaries(md, true, true);
  const env = {};
  const first = md.parse("- first\noutside", env);
  const next = md.parse("- next\n  inside", env);
  expectBalanced(first);
  expectBalanced(next);
  const contents = (tokens: Token[]) =>
    tokens.filter((t) => t.type === "inline").map((t) => t.content);
  expect(contents(first)).toEqual(["first", "outside"]);
  expect(contents(next)).toEqual(["next\ninside"]);
});

it("visits unmatched HTML openers linearly and keeps the following cell separator", () => {
  const count = 2_000;
  const cell = "x" + "<b>".repeat(count);
  let visits = 0;
  const tokenize = htmlTags.tokenizeHtmlTags;
  const observer = vi.spyOn(htmlTags, "tokenizeHtmlTags").mockImplementation(function* (source) {
    for (const tag of tokenize(source)) {
      visits++;
      yield tag;
    }
  });
  try {
    const { tables, ir } = markdownToIRWithMeta("| A | B |\n| --- | --- |\n" + cell + "|y\nTail", {
      tableMode: "block",
      blockBoundaries: "tables-and-lists",
    });
    expect(tables[0]?.rows).toEqual([[cell, "y"]]);
    expect(ir.text.trim()).toBe("Tail");
    expect(visits).toBeGreaterThanOrEqual(count);
    expect(visits).toBeLessThanOrEqual(3 * count);
  } finally {
    observer.mockRestore();
  }
});

it("does not change default GFM rows when a strict renderer shares the parser cache", () => {
  const text = "A|B\n---|---\n1|2\nTail";
  const standard = { tableMode: "block" } as const;
  const rows = () => markdownToIRWithMeta(text, standard).tables[0]?.rows;
  expect(rows()).toEqual([
    ["1", "2"],
    ["Tail", ""],
  ]);
  const strict = markdownToIRWithMeta(text, { ...standard, blockBoundaries: "tables" });
  expect(strict.tables[0]?.rows).toEqual([["1", "2"]]);
  expect(strict.ir.text.trim()).toBe("Tail");
  expect(rows()).toEqual([
    ["1", "2"],
    ["Tail", ""],
  ]);
});

it.each(["block", "code", "bullets"] as const)(
  "parses one strict %s document without paragraph reparses",
  (tableMode) => {
    const parse = vi.spyOn(MarkdownIt.prototype, "parse");
    try {
      const source = "A|B\n---|---\n1|2\nTail\n\n" + "- ~~first\nsecond~~\nOutside\n".repeat(12);
      const { ir } = markdownToIRWithMeta(source, {
        tableMode,
        blockBoundaries: "tables-and-lists",
      });
      expect(ir.listItems).toHaveLength(12);
      expect(ir.styles.filter((span) => span.style === "strikethrough")).toHaveLength(12);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  },
);

it("keeps strict boundaries and resumed ordinals local to the selected render", () => {
  const source = "9. One\nNote\n1. **Two**";
  const options = { blockBoundaries: "tables-and-lists" } as const;
  const standard = markdownToIR(source);
  const strict = markdownToIR(source, options);
  expect(strict.text).toContain("1. Two");
  expect(standard.text).toContain("10. Two");
  const start = strict.text.indexOf("Two");
  expect(strict.styles).toContainEqual({ style: "bold", start, end: start + 3 });
  expect(standard.text).toContain("9. One\nNote");
  expect(markdownToIR(source)).toEqual(standard);
  expect(markdownToIR("1. Fresh", options).text).toBe("1. Fresh");
});

it("retains CommonMark content indentation after wide marker padding", () => {
  const source = "-     code";
  const item = markdownToIR(source).listItems?.[0];

  expect(source.slice(item?.sourceContent?.start, item?.sourceContent?.end)).toBe("    code");
  expect(item?.sourceIndent).toBe(2);
  expect(markdownToIR("-\t  code").listItems?.[0]?.sourceIndent).toBe(2);
});

it("indexes lone carriage returns like the CommonMark parser", () => {
  const source = "- one\r- two";
  const items = markdownToIR(source).listItems ?? [];

  expect(items.map((item) => item.sourceMarker?.start)).toEqual([0, 6]);
  expect(
    items.map((item) => source.slice(item.sourceMarker?.start, item.sourceMarker?.end)),
  ).toEqual(["-", "-"]);
});

it.each<[string, MarkdownIR]>([
  ["(__warning__)", plainIR("(warning)", [makeStyle(1, 8, "bold")])],
  [
    "[obj.__class__]\n\n[obj.__class__]: https://example.org/python",
    plainIR("obj.__class__", [], [makeLink(0, 13, "https://example.org/python")]),
  ],
])("preserves dunder identifiers in %s", (source, expected) => {
  expect(
    markdownToIR(source, {
      autolink: false,
      linkify: false,
      preserveDunderIdentifiers: true,
    }),
  ).toEqual(expected);
});

function styledText(markdown: string): string[] {
  const ir = markdownToIR(markdown);
  return ir.styles
    .filter((span) => span.style === "bold")
    .map((span) => ir.text.slice(span.start, span.end));
}

it("handles supplementary CJK and variation selectors at emphasis boundaries", () => {
  expect(styledText("𰻞𰻞**（ビャンビャン）**麺")).toEqual(["（ビャンビャン）"]);
  expect(styledText("葛󠄀**(こちらが正式表記)**城市")).toEqual(["(こちらが正式表記)"]);
});

it.each<[string, number]>([
  ["Use `one` and ``two`` ticks with ~~old~~ prose.", 0],
  ["```ts", 0],
  ["~~~ts\nconst answer = 42;\n~~~", 18],
])("counts fenced body characters in %j", (text, count) => {
  expect(countMarkdownFencedCodeChars(text)).toBe(count);
});

it("keeps provenance out of the public link span while exposing it to renderers", () => {
  const ir = markdownToIR("README.md [main.ts](https://main.ts)");
  const links: [string, string, "authored" | "linkify"][] = [];
  renderMarkdownWithMarkers(ir, {
    styleMarkers: {},
    escapeText: (text) => text,
    buildLink: (span, text, context) => {
      links.push([span.href, text.slice(span.start, span.end), context.origin]);
      return null;
    },
  });
  expect(ir.links).toEqual([
    { start: 0, end: 9, href: "http://README.md" },
    { start: 10, end: 17, href: "https://main.ts" },
  ]);
  expect(links).toEqual([
    ["http://README.md", "README.md", "linkify"],
    ["https://main.ts", "main.ts", "authored"],
  ]);
});

const metadataKeys = ["styles", "links", "annotations", "listItems", "blocks", "htmlTags"] as const;
function mapMetadata(ir: MarkdownIR, map: (entries: unknown[]) => unknown[]) {
  for (const key of metadataKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(ir, key);
    const value: unknown = descriptor?.value;
    if (Array.isArray(value)) {
      Object.defineProperty(ir, key, { ...descriptor, value: map(value) });
    }
  }
}

function metadataDocument(): IRWithMetadata {
  const source = Array.from(
    { length: 3 },
    (_, i) =>
      `## h${i}\n\n- **b** [x](https://example.com) <i>x</i> https://e.co\n\n[2026] assistant: n`,
  ).join("\n");
  return markdownToIR(source, {
    headingStyle: "rich",
    linkify: true,
    assistantTranscriptRoleHeaders: true,
  });
}

function projectMetadata(ir: MarkdownIR) {
  return {
    ...ir,
    links: ir.links.map((span) => ({ ...span, autoLinked: isAutoLinkedMarkdownLink(span) })),
    listItems: ir.listItems?.map((item) => Object.getOwnPropertyDescriptors(item)),
    blocks: Object.getOwnPropertyDescriptor(ir, "blocks"),
    htmlTags: Object.getOwnPropertyDescriptor(ir, "htmlTags"),
  };
}

function expectSlicedMetadata(chunks: MarkdownIR[], reference: MarkdownIR) {
  let cursor = 0;
  const expected = chunks.map((chunk) => {
    const start = reference.text.indexOf(chunk.text, cursor);
    expect(start).toBeGreaterThanOrEqual(cursor);
    cursor = start + chunk.text.length;
    return sliceMarkdownIR(reference, start, cursor);
  });
  expect(chunks.map(projectMetadata)).toEqual(expected.map(projectMetadata));
}

it.each(["plain", "rendered", "unsorted"] as const)(
  "partitions independent metadata: %s",
  (mode) => {
    const input = metadataDocument();
    expect(metadataKeys.every((key) => (input[key]?.length ?? 0) > 0)).toBe(true);
    if (mode === "unsorted") {
      mapMetadata(input, (value) => [...value.toReversed(), ...value.slice(-1)]);
    }
    const before = structuredClone(projectMetadata(input));
    const limit = 24;
    const chunks =
      mode === "rendered"
        ? renderChunks(input, limit, (chunk) => chunk.text).map((chunk) => chunk.source)
        : chunkMarkdownIR(input, limit);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((chunk) => chunk.text.length <= limit)).toBe(true);
    if (mode === "rendered") {
      expect(chunks.map((chunk) => chunk.text).join("")).toBe(input.text);
    } else {
      expect(chunks.map((chunk) => chunk.text)).toEqual(chunkText(input.text, limit));
    }
    expectSlicedMetadata(chunks, input);
    const links = chunks.flatMap((chunk) => chunk.links);
    expect(new Set(links).size).toBe(links.length);
    expect(links.every((span) => !input.links.includes(span))).toBe(true);
    expect(links.length).toBeGreaterThan(0);
    for (const span of links) {
      span.href = "https://example.org/changed";
    }
    expect(projectMetadata(input)).toEqual(before);
  },
);

it("handles empty parent with nested items", () => {
  expect(markdownToIR("-\n  - Nested only\n- Normal").text).toContain("  • Nested only");
});

it("does not linkify URLs inside raw HTML tag attributes", () => {
  const source =
    '<img src="https://example.com/diagram.png" alt="Diagram"> https://example.com/page';
  const ir = markdownToIR(source);
  expect(ir.text).toBe(source);
  expect(ir.links.map((span) => ir.text.slice(span.start, span.end))).toEqual([
    "https://example.com/page",
  ]);
});

const opening = '<b title="Example\nuser[Thu] note">';
const [imageLabel, imageAlt] = ["<b>x</b> **b** _i_ ~~s~~ `c` \\*e\\*", "<b>x</b> b i s c *e*"];
it.each<[string, MarkdownIR, Parameters<typeof markdownToIR>[1]?]>([
  [
    `${opening}**body**</b>`,
    {
      ...plainIR(`${opening}body</b>`, [makeStyle(opening.length, opening.length + 4, "bold")]),
      htmlTags: [
        htmlTag(0, opening.length, opening, "b"),
        htmlTag(opening.length + 4, opening.length + 8, "</b>", "b", true),
      ],
    },
    { enableSpoilers: true, assistantTranscriptRoleHeaders: true, linkify: false },
  ],
  ["<b[&#114;](https://example.com)>tail", plainIR("<br>tail", [], [makeLink(2, 3)])],
  [
    `before **![${imageLabel}](https://example.com/diagram.png)** after`,
    plainIR(`before ${imageAlt} after`, [makeStyle(7, 7 + imageAlt.length, "bold")]),
  ],
  [
    '<ins>lead</ins> ![<U title="Mark">**x**</U> ![<ins>y</ins>](inner)](outer)',
    plainIR('lead <U title="Mark">x</U> <ins>y</ins>', [makeStyle(0, 4, "underline")]),
    { enableHtmlUnderline: true },
  ],
  [
    "before <b>x</b> ||<i>y</i>|| after",
    {
      ...plainIR("before <b>x</b> <i>y</i> after", [makeStyle(16, 24, "spoiler")]),
      htmlTags: [
        htmlTag(7, 10, "<b>", "b"),
        htmlTag(11, 15, "</b>", "b", true),
        htmlTag(16, 19, "<i>", "i"),
        htmlTag(20, 24, "</i>", "i", true),
      ],
    },
    { enableSpoilers: true },
  ],
])("preserves authored HTML provenance: %s", (source, expected, options) => {
  const ir = markdownToIR(source, options);
  expect({ ...ir, htmlTags: ir.htmlTags }).toEqual({ ...expected, htmlTags: expected.htmlTags });
});

it("transfers only whole tags with the text's complete code points", () => {
  const source = markdownToIR("a🐱<b>x</b>");
  const sliced = sliceMarkdownIR(source, 2, 6);
  const target = markdownToIR("prefix");
  appendMarkdownIR(target, sliced);

  expect(sliced.text).toBe("🐱<b>");
  expect(target).toMatchObject({ text: "prefix🐱<b>", htmlTags: [htmlTag(8, 11, "<b>", "b")] });
  expect(source.htmlTags?.[0]?.start).toBe(3);
  expect(sliceMarkdownIR(source, 4, 6).htmlTags).toBeUndefined();
  expect(Object.keys(target)).not.toContain("htmlTags");
  expect(JSON.stringify(target)).not.toContain("htmlTags");
});

it("does not turn chunked tag fragments into authored tags", () => {
  const chunks = renderChunks(markdownToIR("a<b>x</b>"), 4, (ir) => ir.text);

  expect(chunks.map(({ rendered, source }) => [rendered, source.htmlTags])).toEqual([
    ["a<b>", [htmlTag(1, 4, "<b>", "b")]],
    ["x</b", undefined],
    [">", undefined],
  ]);
});

it("carries authored tags through table cells and bullet projection", () => {
  const source = "| Value |\n| --- |\n| **<b>x</b>** |";
  const { tables } = markdownToIRWithMeta(source, { tableMode: "block" });
  const cell = tables[0]?.rowCells[0]?.[0];
  expect(cell).toMatchObject({
    text: "<b>x</b>",
    htmlTags: [htmlTag(0, 3, "<b>", "b"), htmlTag(4, 8, "</b>", "b", true)],
  });
  expect(Object.keys(cell ?? {})).not.toContain("htmlTags");
  const bullets = markdownToIR(source, { tableMode: "bullets" });
  expect(bullets).toMatchObject({
    text: "• Value: <b>x</b>",
    htmlTags: [htmlTag(9, 12, "<b>", "b"), htmlTag(13, 17, "</b>", "b", true)],
  });
});

it("preserves code-owned table cell edges surrounded by ordinary whitespace", () => {
  const { tables } = markdownToIRWithMeta("| V |\n| --- |\n| &nbsp;` `&nbsp; |", {
    tableMode: "block",
  });

  expect(tables[0]?.rowCells[0]?.[0]).toEqual(plainIR(" ", [makeStyle(0, 1, "code")]));
});

it("projects UTF-16 formatting boundaries through insertion, replacement, and removal", () => {
  const result = applyMarkdownTextEdits("😀 abc tail", [
    { start: 7, end: 11, text: "" },
    { start: 0, end: 0, text: "#" },
    { start: 3, end: 6, text: "`abc`" },
  ]);

  expect(result.text).toBe("#😀 `abc` ");
  expect([0, 2, 3, 6, 7, 11].map(result.mapOffset)).toEqual([1, 3, 4, 9, 10, 10]);
  expect(result.text.slice(result.mapOffset(3), result.mapOffset(6))).toBe("`abc`");
});

it("keeps equal-position insertions in caller order and leaves an empty projection unchanged", () => {
  const result = applyMarkdownTextEdits("XY", [
    { start: 1, end: 1, text: "first" },
    { start: 1, end: 1, text: "second" },
  ]);

  expect(result.text).toBe("XfirstsecondY");
  expect(result.mapOffset(1)).toBe(12);
  const unchanged = applyMarkdownTextEdits("😀XY", []);
  expect(unchanged.text).toBe("😀XY");
  expect(unchanged.mapOffset(2)).toBe(2);
});
