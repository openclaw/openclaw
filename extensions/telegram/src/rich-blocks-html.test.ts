import { assert, describe, expect, it } from "vitest";
import { measureInputRichBlocks, type InputRichBlock } from "./rich-block-model.js";
import { splitTelegramRichBlocks } from "./rich-block-split.js";
import { markdownToTelegramRichBlocks } from "./rich-blocks.js";

function blocksFor(markdown: string): InputRichBlock[] {
  return markdownToTelegramRichBlocks(markdown).blocks;
}

function single(markdown: string): InputRichBlock {
  const blocks = blocksFor(markdown);
  expect(blocks).toHaveLength(1);
  assert(blocks[0]);
  return blocks[0];
}

function expectLiteral(markdown: string, ...content: string[]) {
  const blocks = blocksFor(markdown);
  expect(blocks.every((block) => block.type === "paragraph")).toBe(true);
  for (const text of content) {
    expect(JSON.stringify(blocks)).toContain(text);
  }
}

describe("block HTML islands", () => {
  it("keeps Markdown lists inside <details> islands", () => {
    const block = single("<details><summary>List</summary>\n\n- item A\n- item B\n\n</details>");
    assert(block.type === "details");
    expect(block.summary).toBe("List");
    expect(block.blocks).toHaveLength(1);
    expect(block.blocks[0]?.type).toBe("paragraph");
    const serialized = JSON.stringify(block);
    expect(serialized).toContain("• item A");
    expect(serialized).toContain("• item B");
    expect(serialized).not.toContain("<details>");
  });

  it("preserves styled HTML links and entity data (skip detection: true)", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      '<details><summary>More</summary><h3><a href="https://example.com/**path**?q&#61;&quot;hi&quot;">**A &amp; &#38; &amp;amp; \\&amp; A   B\nC&nbsp;D**</a></h3></details>',
      { skipEntityDetection: true },
    );
    const text = {
      type: "url",
      url: 'https://example.com/**path**?q="hi"',
      text: { type: "bold", text: "A & & &amp; &amp; A   B\nC\u00a0D" },
    };
    expect(blocks).toEqual([
      { type: "details", summary: "More", blocks: [{ type: "heading", size: 3, text }] },
    ]);
    expect(plainText).toBe("More\nA & & &amp; &amp; A   B\nC\u00a0D");
  });

  it("ignores tag-shaped code while finding the details summary", () => {
    const block = single("<details><summary><code><summary></code>Title</summary>Body</details>");
    assert(block.type === "details");
    expect(block.summary).toEqual([{ type: "code", text: "<summary>" }, "Title"]);
    expect(block.blocks).toEqual([{ type: "paragraph", text: "Body" }]);
  });

  it("reports wide-table degradation inside a disclosure", () => {
    const header = `| ${Array.from({ length: 21 }, (_, index) => `H${index + 1}`).join(" | ")} |`;
    const separator = `| ${Array.from({ length: 21 }, () => "---").join(" | ")} |`;
    const row = `| ${Array.from({ length: 21 }, (_, index) => String(index + 1)).join(" | ")} |`;
    const { blocks, degradationReasons } = markdownToTelegramRichBlocks(
      `<details><summary>Wide</summary>\n\n${header}\n${separator}\n${row}\n\n</details>`,
    );
    expect(degradationReasons).toEqual(["table-ascii"]);
    expect(blocks).toMatchObject([{ type: "details", blocks: [{ type: "pre" }] }]);
    expect(JSON.stringify(blocks)).toContain("H21");
  });
  it("keeps inline code tags inside their authored disclosure", () => {
    const block = single(
      "<details><summary>Code</summary>\n\nKeep `</details>` literal.\n\n</details>",
    );
    expect(block).toMatchObject({ type: "details", blocks: [{ type: "paragraph" }] });
    expect(JSON.stringify(block)).toContain("</details>");
  });

  it.each([
    [2147483646, [2147483646, 2147483647]],
    [2147483647, [1, 2]],
  ] as const)(
    "keeps every HTML list label in Telegram's integer range: start=%i",
    (start, values) => {
      const block = single(`<ol start="${start}"><li>a</li><li>b</li></ol>`);
      assert(block.type === "list");
      expect(block.items.map((item) => item.value)).toEqual(values);
    },
  );

  it.each([
    [
      "ordinary media",
      '<img src="https://example.com/a.png"/>\n\n<video src="https://example.com/a.mp4"></video>\n\n<audio src="https://example.com/a.mp3"></audio>',
      ["photo", "video", "audio"],
    ],
    [
      "GIF animations",
      '<img src="https://example.com/a.gif"/>\n\n<video src="https://example.com/b.gif"></video>',
      ["animation", "animation"],
    ],
    [
      "voice notes",
      '<audio src="https://example.com/a.opus"></audio>\n\n<audio src="https://example.com/b.ogg"></audio>',
      ["voice_note", "voice_note"],
    ],
  ] as const)("maps %s islands", (_name, markdown, types) => {
    expect(blocksFor(markdown).map((block) => block.type)).toEqual(types);
  });

  it.each([
    ["malformed suffix", "2x", "3y"],
    ["unsafe integer", "9007199254740993", "9007199254740993"],
  ])("ignores malformed raw HTML table spans: %s", (_label, colspan, rowspan) => {
    const block = single(
      `<table><tr><td colspan="${colspan}" rowspan="${rowspan}">bad span</td><td>next</td></tr></table>`,
    );
    assert(block.type === "table");
    expect(block.cells[0]?.[0]).toEqual({ text: "bad span", align: "left", valign: "middle" });
    expect(block.cells[0]?.[1]).toEqual({ text: "next", align: "left", valign: "middle" });
  });

  it("keeps unclosed table children literal", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks("<table><tr><td>Unclosed</table>");
    expect(blocks.every((block) => block.type === "paragraph")).toBe(true);
    expect(plainText).toContain("<tr><td>Unclosed");
  });

  it("keeps prototype-named HTML literal (</constructor>)", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      "a <constructor><sup>**x**</sup></constructor> here",
    );
    expect(plainText).toBe("a <constructor><sup>x</sup></constructor> here");
    expect(blocks).toMatchObject([
      { type: "paragraph", text: expect.arrayContaining([{ type: "bold", text: "x" }]) },
    ]);
  });

  it("keeps unsupported HTML ownership across Markdown tables", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      "<custom>\n\n| Header |\n| --- |\n| <sup>**x**</sup> |\n\n</custom>",
    );
    expect(plainText).toContain("<sup>x</sup>");
    const table = blocks.find((block) => block.type === "table");
    expect(table?.cells[1]?.[0]?.text).toEqual(
      expect.arrayContaining([{ type: "bold", text: "x" }]),
    );
  });

  it("keeps HTML active in a table before an unsupported wrapper", () => {
    const blocks = blocksFor("| Header |\n| --- |\n| <sup>**x**</sup> |\n\n<custom>after</custom>");
    expect(blocks[0]).toMatchObject({
      type: "table",
      cells: [
        [{ text: "Header" }],
        [{ text: { type: "superscript", text: { type: "bold", text: "x" } } }],
      ],
    });
  });

  it("counts rowspan carryover toward the table column limit", () => {
    const secondRow = Array.from({ length: 20 }, (_, i) => `<td>c${i}</td>`).join("");
    const block = single(`<table><tr><td rowspan="2">left</td></tr><tr>${secondRow}</tr></table>`);
    expect(block.type).toBe("pre");
  });

  it("does not interpret an attribute suffix as expandable", () => {
    const quote = single(
      '<blockquote data-not_expandable="1" x:expandable x.expandable>Text</blockquote>',
    );
    expect(quote.type).toBe("blockquote");
  });

  it("keeps a marked quote's blocks, formatting and credit without changing normal quotes", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      "<blockquote expandable><p><b>Intro</b></p><ul><li>one</li></ul><table><tr><td>A</td></tr></table><cite>Source</cite></blockquote>\n\n<blockquote>Plain</blockquote>\n\n> Normal",
    );
    expect(blocks).toMatchObject([
      {
        type: "expandable_blockquote",
        blocks: [
          { type: "paragraph", text: { type: "bold", text: "Intro" } },
          { type: "list", items: [{ blocks: [{ type: "paragraph", text: "one" }] }] },
          { type: "table", cells: [[{ text: "A" }]] },
        ],
        credit: "Source",
      },
      { type: "blockquote", blocks: [{ type: "paragraph", text: "Plain" }] },
      { type: "blockquote", blocks: [{ type: "paragraph", text: "Normal" }] },
    ]);
    expect(plainText).toBe("Intro\n• one\nA\n— Source\nPlain\nNormal");
  });

  it.each([
    ["blockquote", ""],
    ["expandable_blockquote", " expandable"],
  ] as const)("splits an oversized %s with the credit only on the last piece", (type, attr) => {
    const text = `${"q".repeat(50)} ${"r".repeat(50)}`;
    const blocks = blocksFor(`<blockquote${attr}>${text}<cite>Author</cite></blockquote>`);
    const pieces = splitTelegramRichBlocks(blocks, { textLimit: 64 });
    const quotes = pieces.flat();
    expect(quotes.length).toBeGreaterThan(1);
    const parts = quotes.map((quote, index) => {
      expect(quote.type).toBe(type);
      assert(quote.type === "blockquote" || quote.type === "expandable_blockquote");
      expect(quote.credit).toBe(index === quotes.length - 1 ? "Author" : undefined);
      const paragraph = quote.blocks[0];
      assert(paragraph?.type === "paragraph");
      return paragraph.text;
    });
    expect(parts.join("")).toBe(text);
    for (const chunk of pieces) {
      expect(measureInputRichBlocks(chunk).chars).toBeLessThanOrEqual(64);
    }
  });

  it("keeps rowspan tables atomic when splitting", () => {
    const block = single(
      `<table><tr><td rowspan="2">${"a".repeat(40)}</td><td>${"b".repeat(40)}</td></tr><tr><td>${"c".repeat(40)}</td></tr></table>`,
    );
    const pieces = splitTelegramRichBlocks([block], { textLimit: 64 });
    expect(pieces.flat().filter((piece) => piece.type === "table")).toHaveLength(1);
  });

  it.each<[string, string[]]>([
    ['<tg-map lat="48.8north" long="2.3east" zoom="10"/>', []],
    [
      '<figure><img src="https://example.com/a.jpg"/><figcaption>one</figcaption><figcaption>two</figcaption></figure>\n\n<table><caption>x</caption><caption>y</caption><tr><td>a</td></tr></table>',
      ["two", "y"],
    ],
    ["<table><tr>warning<td>x</td></tr></table>", ["warning"]],
    [
      '<tg-collage>warning<img src="https://example.com/a.png"/></tg-collage>\n\n<ul>stray<li>item</li></ul>',
      ["warning", "stray"],
    ],
    [
      '<tg-collage><img src="https://example.com/ok.png"/><img src="http://example.com/bad.png"/></tg-collage>',
      ["bad.png"],
    ],
  ])("keeps rejected HTML and its content literal: %s", (markdown, content) => {
    expectLiteral(markdown, ...content);
  });
});

describe("inline HTML islands", () => {
  it.each<[string, string, string[], string[]]>([
    [
      "supported inline tags",
      'H<sub>2</sub>O E=mc<sup>2</sup> <mark>note</mark> <tg-spoiler>secret</tg-spoiler> <tg-math>E=mc^2</tg-math> <tg-emoji emoji-id="5368324170671202286">😀</tg-emoji>',
      [
        '"subscript"',
        '"superscript"',
        '"marked"',
        '"spoiler"',
        '"mathematical_expression"',
        '"custom_emoji"',
        "5368324170671202286",
      ],
      [],
    ],
    [
      "fragment hrefs as anchor links",
      'go <a href="#top">back</a> and [also](#top)',
      ['"anchor_link"', '"anchor_name":"top"'],
      ['"url":"#top"'],
    ],
    [
      "non-numeric emoji ids as alternative text",
      '<tg-emoji emoji-id="not-numeric">😀</tg-emoji> hi',
      ["😀"],
      ['"custom_emoji"'],
    ],
    [
      "unclosed tags as literal text",
      "value is <sup>oops and more text",
      ["<sup>oops"],
      ['"superscript"'],
    ],
  ])("preserves %s", (_name, markdown, contains, excludes) => {
    const serialized = JSON.stringify(blocksFor(markdown));
    for (const text of contains) {
      expect(serialized).toContain(text);
    }
    for (const text of excludes) {
      expect(serialized).not.toContain(text);
    }
  });
});

describe("tg-time inline islands", () => {
  const unix = 1647531900;

  it("maps valid tg-time tags to date_time nodes that keep their fallback text", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      `Due <tg-time unix="${unix}" format="wDT">22:45 tomorrow</tg-time>, **<tg-time unix="${unix}" format="r">soon <i>now</i></tg-time>** or <tg-time unix="${unix}">A &amp;amp; B</tg-time>.`,
    );
    expect(blocks).toEqual([
      {
        type: "paragraph",
        text: [
          "Due ",
          { type: "date_time", text: "22:45 tomorrow", unix_time: unix, date_time_format: "wDT" },
          ", ",
          {
            type: "bold",
            text: { type: "date_time", text: "soon now", unix_time: unix, date_time_format: "r" },
          },
          " or ",
          { type: "date_time", text: "A &amp; B", unix_time: unix, date_time_format: "" },
          ".",
        ],
      },
    ]);
    expect(plainText).toBe("Due 22:45 tomorrow, soon now or A &amp; B.");
  });

  it.each([
    'unix="-1"',
    'unix="0"',
    'unix="1.5"',
    'unix="2147483648"',
    'unix="1793793600000"',
    'datetime="2026-11-03T10:00:00Z"',
    'format="t"',
    `unix="${unix}" format="x"`,
    `unix="${unix}" format="rt"`,
  ])("keeps only the text of a tg-time with invalid attributes: %s", (attrs) => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      `at <tg-time ${attrs}>noon</tg-time>!`,
    );
    expect(plainText).toBe("at noon!");
    expect(JSON.stringify(blocks)).not.toMatch(/date_time|tg-time/);
  });

  it("never slices a date_time node across split pieces", () => {
    const { blocks } = markdownToTelegramRichBlocks(
      `${"x".repeat(60)} <tg-time unix="${unix}" format="t">22:45 tomorrow</tg-time>`,
    );
    const chunks = splitTelegramRichBlocks(blocks, { textLimit: 64 });
    const serialized = JSON.stringify(chunks);
    expect(chunks.length).toBeGreaterThan(1);
    expect(serialized.match(/"date_time"/g)).toHaveLength(1);
    expect(serialized).toContain('"text":"22:45 tomorrow"');
  });
});
