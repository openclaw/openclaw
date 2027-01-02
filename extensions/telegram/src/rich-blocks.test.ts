import { markdownToIRWithMeta } from "openclaw/plugin-sdk/text-chunking";
import { describe, expect, it, vi } from "vitest";
import { markdownToTelegramHtml } from "./format.js";
import {
  inputRichBlocksToPlainText,
  countRichTextChars,
  richTextToPlainString,
  measureInputRichBlocks,
  type InputRichBlock,
  type RichText,
  type RichBlockTableCell,
} from "./rich-block-model.js";
import { splitTelegramRichBlocks } from "./rich-block-split.js";
import { markdownToTelegramRichBlocks } from "./rich-blocks.js";
import {
  buildTelegramRichBlocksPlan,
  buildTelegramRichMarkdownPlan,
  splitTelegramRichMessageTextChunks,
} from "./rich-message.js";
import { planTelegramTextDeliveryPages } from "./telegram-text-delivery.js";

const paragraph = (text: RichText): InputRichBlock => ({ type: "paragraph", text });
const mention = (id: number): RichText => ({
  type: "text_mention",
  text: "Sam",
  user: { id, is_bot: false, first_name: "" },
});
const firstText = (blocks: InputRichBlock[]): RichText =>
  blocks[0]?.type === "paragraph" ? blocks[0].text : "";
const pagesFor = (text: string, maxChars = 32_768) =>
  planTelegramTextDeliveryPages({ text, maxChars, richMessages: true });
const pageBlocks = (pages: ReturnType<typeof pagesFor>) =>
  pages.map((page) => page.richMessage?.blocks ?? []);
const pageText = (pages: ReturnType<typeof pagesFor>) =>
  pages
    .map((page) => page.plainText)
    .join("")
    .replace(/\s/g, "");
const makeCell = (text: string): RichBlockTableCell => ({
  text,
  align: "left",
  valign: "middle",
});
type Metric = keyof ReturnType<typeof measureInputRichBlocks>;
function expectBudget(chunks: InputRichBlock[][], metric: Metric, limit: number) {
  for (const chunk of chunks) {
    expect(measureInputRichBlocks(chunk)[metric]).toBeLessThanOrEqual(limit);
  }
}

function* textNodes(text: RichText): Generator<Exclude<RichText, string | RichText[]>> {
  if (typeof text === "string") {
    return;
  }
  if (Array.isArray(text)) {
    for (const part of text) {
      yield* textNodes(part);
    }
  } else {
    yield text;
    if ("text" in text) {
      yield* textNodes(text.text);
    }
  }
}
function collectLinkTargets(text: RichText): string[] {
  return [...textNodes(text)].flatMap((node) =>
    node.type === "url" ? [node.url] : node.type === "anchor_link" ? [`#${node.anchor_name}`] : [],
  );
}
const hasStyle = (text: RichText, style: string) =>
  [...textNodes(text)].some((node) => node.type === style);

describe("markdownToTelegramRichBlocks", () => {
  it("maps task checkboxes from flattened text to native blocks", () => {
    const rendered = markdownToTelegramRichBlocks("- [ ] todo\n- [x] done");
    expect(rendered.blocks).toEqual([
      {
        type: "list",
        items: [
          { blocks: [paragraph("todo")], has_checkbox: true },
          { blocks: [paragraph("done")], has_checkbox: true, is_checked: true },
        ],
      },
    ]);
    expect(rendered.plainText).toBe("• [ ] todo\n• [x] done");
  });

  it("keeps the classic sendMessage list path byte-identical", () => {
    expect(markdownToTelegramHtml("- [ ] todo\n- [x] done\n\n4. fourth\n5. fifth")).toBe(
      "• [ ] todo\n• [x] done\n\n4. fourth\n5. fifth",
    );
  });

  it("includes surrounding blockquotes in the 16-level nesting budget", () => {
    const markdown = Array.from(
      { length: 16 },
      (_, index) => `> ${"  ".repeat(index)}- level ${index + 1}`,
    ).join("\n");
    const rendered = markdownToTelegramRichBlocks(markdown);
    expect(rendered.degradationReasons).toEqual(["list-limit"]);
    expect(JSON.stringify(rendered.blocks)).not.toContain('"type":"list"');
  });

  it.each([
    ["**start https://example.com** end", ["bold"], []],
    ["`a`**`b`**`c`", ["code", "bold"], []],
    ["README.md [README.md](https://README.md)", ["code"], ["https://README.md"]],
  ] as const)("preserves authored style and link boundaries: %s", (source, styles, urls) => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(source);
    const text = firstText(blocks);
    for (const style of styles) {
      expect(hasStyle(text, style)).toBe(true);
    }
    expect(collectLinkTargets(text)).toEqual(urls);
    if (source === "`a`**`b`**`c`") {
      expect(plainText).toBe("abc");
    }
  });

  it.each([
    ["Ruteoversikten: https://example.vercel.app/spa/", true, ["https://example.vercel.app/spa/"]],
    ["see https://example.com/flow?a=1&b=2", true, []],
    ["https://example.com/spa", false, []],
    ["note: README.md", true, []],
  ] as const)(
    "preserves bare links with detection policy (#171111): %s",
    (source, skipEntityDetection, urls) => {
      const { blocks, plainText } = markdownToTelegramRichBlocks(source, { skipEntityDetection });
      expect(collectLinkTargets(firstText(blocks))).toEqual(urls);
      expect(plainText).toBe(source);
      expect(hasStyle(firstText(blocks), "code")).toBe(false);
    },
  );

  it.each<[string, RichText, string]>([
    ["[Nova_Core.md](file:///home/x/workspace/Nova_Core.md)", "Nova_Core.md", "Nova_Core.md"],
    [
      "&lt;b&gt;**literal**&lt;/b&gt; ![<i>alt</i>](https://example.com/image.png) <b[r](https://example.com/qa)>tail",
      [
        "<b>",
        { type: "bold", text: "literal" },
        "</b> <i>alt</i> <b",
        { type: "url", url: "https://example.com/qa", text: "r" },
        ">tail",
      ],
      "<b>literal</b> <i>alt</i> <br>tail",
    ],
    ["Hi [Sam](tg://user?id=123456789)!", ["Hi ", mention(123456789), "!"], "Hi Sam!"],
    ["<!A &amp; <b>literal</b>>", "<!A &amp; <b>literal</b>>", "<!A &amp; <b>literal</b>>"],
    [
      '<a href="https://example.com">\nuser[Thu] trailing</a>',
      expect.arrayContaining([
        { type: "code", text: "user[Thu]" },
        { type: "url", url: "https://example.com", text: " trailing" },
      ]),
      "\nuser[Thu] trailing",
    ],
    [
      "[A ||B](https://example.com) C|| D",
      [
        { type: "url", url: "https://example.com", text: ["A ", { type: "spoiler", text: "B" }] },
        { type: "spoiler", text: " C" },
        " D",
      ],
      "A B C D",
    ],
  ])("preserves paragraph structure and text: %s", (source, text, plainText) => {
    const result = markdownToTelegramRichBlocks(source);
    expect(result.blocks).toEqual([paragraph(text)]);
    expect(result.plainText).toBe(plainText);
  });

  it("emits tg://user ID links inside HTML islands as text mentions", () => {
    expect(
      markdownToTelegramRichBlocks(
        '<details><summary>More</summary><div><a href="tg://user?id=42">Sam</a></div></details>',
      ).blocks,
    ).toEqual([{ type: "details", summary: "More", blocks: [paragraph(mention(42))] }]);
  });

  it("preserves authored https://example.com links with code-only labels", () => {
    const { blocks, plainText } = markdownToTelegramRichBlocks(
      "`a`[`foo`](https://example.com)`z`",
    );
    const text = firstText(blocks);
    expect(collectLinkTargets(text)).toEqual(["https://example.com"]);
    expect(hasStyle(text, "code")).toBe(true);
    expect(plainText).toBe("afooz");
  });

  it("uses code tables when tableMode is code", () => {
    const { blocks } = markdownToTelegramRichBlocks("| H1 | H2 |\n| --- | --- |\n| 1 | 2 |", {
      tableMode: "code",
    });
    expect(blocks.some((block) => block.type === "pre")).toBe(true);
    expect(blocks.some((block) => block.type === "table")).toBe(false);
  });

  it("keeps unsupported local links as visible text and wraps file refs as code", () => {
    const { blocks } = markdownToTelegramRichBlocks(
      "[scripts/yougile.py](/home/user/scripts/yougile.py#L41) and [config](./openclaw.json)",
    );
    const plain = inputRichBlocksToPlainText(blocks);
    expect(plain).toContain("scripts/yougile.py");
    expect(plain).toContain("config");
    expect(collectLinkTargets(firstText(blocks))).toEqual([]);
  });
});

describe("splitTelegramRichBlocks", () => {
  it("uses the same text positions in every kind of rich node", () => {
    const text = "🍎e\u0301";
    const styles: RichText[] = (
      [
        "bold",
        "italic",
        "underline",
        "strikethrough",
        "code",
        "spoiler",
        "marked",
        "subscript",
        "superscript",
      ] as const
    ).map((type) => ({ type, text }));
    const nodes: RichText[] = [
      "",
      text,
      ...styles,
      mention(1),
      { type: "url", url: "https://example.org", text },
      { type: "anchor_link", anchor_name: "target", text },
      { type: "custom_emoji", alternative_text: text, custom_emoji_id: "42" },
      { type: "mathematical_expression", expression: text },
      { type: "date_time", unix_time: 123, date_time_format: "r", text: styles },
    ];
    for (const node of [...nodes, nodes]) {
      expect(countRichTextChars(node)).toBe(richTextToPlainString(node).length);
    }
  });

  it("keeps an oversized atom intact and starts the following page at the right character", () => {
    const atom: RichText = { type: "mathematical_expression", expression: "x+y+z" };
    expect(splitTelegramRichBlocks([paragraph([atom, "ab🍎c"])], { textLimit: 3 })).toEqual([
      [paragraph(atom)],
      [paragraph("ab")],
      [paragraph("🍎c")],
    ]);
  });

  it("makes progress through a cluster larger than a page", () => {
    const text = "👩🏾‍🚀!";
    const pages = splitTelegramRichBlocks([paragraph(text)], { textLimit: 2 });
    const parts = pages.map((page) => inputRichBlocksToPlainText(page));
    expect(parts.join("")).toBe(text);
    expect(parts.every((part) => part.length > 0 && part.length <= 2 && part.isWellFormed())).toBe(
      true,
    );
    expect(splitTelegramRichBlocks([], { textLimit: 2 })).toEqual([]);
    expect(splitTelegramRichBlocks([paragraph("")], { textLimit: 2 })).toEqual([[paragraph("")]]);
  });

  it("moves both styled halves of a cluster to the next page", () => {
    const bold = (text: string): RichText => ({ type: "bold", text });
    const italic: RichText = { type: "italic", text: "🏾!" };
    expect(
      splitTelegramRichBlocks([paragraph([bold("abcd👍"), italic])], { textLimit: 6 }),
    ).toEqual([[paragraph(bold("abcd"))], [paragraph([bold("👍"), italic])]]);
  });

  it("keeps a separately styled accent with its letter", () => {
    const prefix = "a".repeat(11);
    const accent = { type: "bold", text: "\u0301end" } as const;
    const pages = splitTelegramRichBlocks([{ type: "paragraph", text: [prefix + "e", accent] }], {
      textLimit: 12,
    });
    expect(pages).toEqual([
      [{ type: "paragraph", text: prefix }],
      [{ type: "paragraph", text: ["e", accent] }],
    ]);
  });

  it("bounds segmentation across many non-ASCII pages", () => {
    const text = "日".repeat(8192);
    const segment = vi.spyOn(Intl.Segmenter.prototype, "segment");
    try {
      const pages = splitTelegramRichBlocks([{ type: "paragraph", text }], { textLimit: 64 });
      expect(pages.map((page) => inputRichBlocksToPlainText(page)).join("")).toBe(text);
      expect(segment.mock.calls.reduce((sum, [part]) => sum + part.length, 0)).toBeLessThan(
        text.length * 3,
      );
    } finally {
      segment.mockRestore();
    }
  });

  it.each(["👍🏾", "👩🏾‍🚀", "🇬🇱", "e\u0301", "🍎"])(
    "moves the whole %s to the next rich paragraph when it fits there",
    (character) => {
      const prefix = "a".repeat(12 - Math.floor(character.length / 2));
      const chunks = splitTelegramRichBlocks(
        [{ type: "paragraph", text: prefix + character + "end" }],
        { textLimit: 12 },
      );
      expect(chunks).toEqual([
        [{ type: "paragraph", text: prefix }],
        [{ type: "paragraph", text: character + "end" }],
      ]);
    },
  );

  it("does not split surrogate pairs at oversized-block boundaries", () => {
    const text = `${"a".repeat(63)}😀tail`;
    const chunks = splitTelegramRichBlocks([{ type: "pre", text }], { textLimit: 64 });
    const pieces = chunks.flat().filter((block) => block.type === "pre");
    expect(chunks.length).toBeGreaterThan(1);
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);
    for (const piece of pieces) {
      expect(piece.text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
    }
  });

  it("keeps link targets when an oversized styled paragraph splits", () => {
    const { blocks } = markdownToTelegramRichBlocks(
      `${"x".repeat(60)} [docs](https://example.com/${"y".repeat(40)}) tail`,
    );
    const chunks = splitTelegramRichBlocks(blocks, { textLimit: 64 });
    expect(chunks.length).toBeGreaterThan(1);
    const urls = chunks
      .flat()
      .flatMap((block) => (block.type === "paragraph" ? collectLinkTargets(block.text) : []));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.startsWith("https://example.com/"))).toBe(true);
    expect(urls.every((url) => url === `https://example.com/${"y".repeat(40)}`)).toBe(true);
  });

  it("splits oversized tables at inner boundaries", () => {
    const chunks = splitTelegramRichBlocks(
      [
        {
          type: "table",
          cells: [
            [{ ...makeCell("h".repeat(40)), is_header: true }],
            [makeCell("c".repeat(40))],
            [makeCell("d".repeat(40))],
          ],
        },
      ],
      { textLimit: 64 },
    );
    expectBudget(chunks, "chars", 64);
    expect(
      chunks
        .flat()
        .flatMap((block) =>
          block.type === "table" ? block.cells.map((row) => row.map((cell) => cell.text)) : [],
        ),
    ).toEqual([["h".repeat(40)], ["c".repeat(40)], ["d".repeat(40)]]);
  });

  it("enforces recursive block limits for details children", () => {
    const children = Array.from({ length: 6 }, (_, index) => paragraph(`entry ${index}`));
    const block: InputRichBlock = { type: "details", blocks: children, summary: "Summary" };

    const chunks = splitTelegramRichBlocks([block], { blockLimit: 5 });

    expect(chunks).toHaveLength(2);
    expectBudget(chunks, "blocks", 5);
    expect(
      chunks
        .flat()
        .flatMap((part) =>
          part.type === "blockquote" || part.type === "details" ? part.blocks : [],
        ),
    ).toEqual(children);
  });

  it.each([32_768, 32_767])(
    "keeps one summary of length %i when photo captions cannot fit beside it",
    (length) => {
      const summary = "s".repeat(length);
      const photos = Array.from({ length: 21 }, (_, index): InputRichBlock => ({
        type: "photo",
        photo: { type: "photo", media: `https://example.com/${index + 1}.jpg` },
        caption: { text: `photo-${index + 1}` },
      }));
      const blocks = [...photos, paragraph("abc")];
      const pages = splitTelegramRichMessageTextChunks({
        plan: buildTelegramRichBlocksPlan([{ type: "details", summary, blocks }], {
          skipEntityDetection: true,
        }),
        textLimit: 32_768,
      });
      const chunks = pages.map((page) => page.richMessage.blocks);

      expectBudget(chunks, "chars", 32_768);
      expectBudget(chunks, "media", 20);
      expect(chunks).toEqual([
        [paragraph(summary)],
        photos.slice(0, 20),
        [...photos.slice(20), paragraph("abc")],
      ]);
      expect(pages.map((page) => page.plainText).join("\n")).toBe(
        inputRichBlocksToPlainText([paragraph(summary), ...blocks]),
      );
    },
  );

  it.each([0, 20])(
    "keeps a list intact when a summary leaves one character (%i photos)",
    (count) => {
      const summary = "s".repeat(32_767);
      const photos = Array.from({ length: count }, (_, index) => ({
        type: "photo",
        photo: { type: "photo", media: `https://example.com/${index}.jpg` },
        caption: { text: "x" },
      }));
      const figures = photos
        .map(
          ({ photo }) => `<figure><img src="${photo.media}"/><figcaption>x</figcaption></figure>`,
        )
        .join("");
      const plan = buildTelegramRichMarkdownPlan(
        `<details><summary>${summary}</summary><ul><li>${figures}<p>abc</p></li></ul></details>`,
        { skipEntityDetection: true },
      );
      const pages = splitTelegramRichMessageTextChunks({ plan, textLimit: 32_768 });

      expect(pages).toHaveLength(2);
      expect(pages.map((page) => page.richMessage.blocks)).toEqual([
        [paragraph(summary)],
        [{ type: "list", items: [{ blocks: [...photos, paragraph("abc")] }] }],
      ]);
    },
  );

  it.each([32_649, 32_650])(
    "uses the remaining Telegram capacity for a list with 20 photos and %i characters",
    (length) => {
      const summary = "s".repeat(99);
      const photos = Array.from({ length: 20 }, (_, index): InputRichBlock => ({
        type: "photo",
        photo: { type: "photo", media: `https://example.com/${index}.jpg` },
        caption: { text: "x" },
      }));
      const text = paragraph("a".repeat(length));
      const wrap = (blocks: InputRichBlock[]): InputRichBlock => ({
        type: "details",
        summary,
        blocks: [{ type: "list", items: [{ blocks }] }],
      });
      const chunks = splitTelegramRichBlocks([wrap([...photos, text])], { textLimit: 100 });

      const expected =
        length === 32_649 ? [[wrap([...photos, text])]] : [[wrap(photos)], [wrap([text])]];
      expect(chunks.length).toBe(expected.length);
      expectBudget(chunks, "chars", 32_768);
      expect(chunks).toEqual(expected);
    },
  );

  it.each([2, 3])("preserves closed details around %i complete paragraphs", (count) => {
    const summary = "s".repeat(17_000);
    const paragraphs = Array.from({ length: count }, (_, i) => paragraph(String(i).repeat(12_000)));
    const wrap = (blocks: InputRichBlock[]): InputRichBlock => ({
      type: "details",
      summary,
      blocks,
    });
    const chunks = splitTelegramRichBlocks([wrap(paragraphs)], { textLimit: 32_768 });

    expectBudget(chunks, "chars", 32_768);
    expect(chunks).toEqual(paragraphs.map((part) => [wrap([part])]));
  });

  it.each([false, true])(
    "preserves the paragraph in a split list item with two characters left (quoted: %s)",
    (quoted) => {
      const photos = Array.from({ length: 21 }, (_, i): InputRichBlock => ({
        type: "photo",
        photo: { type: "photo", media: `https://example.com/${i}.jpg` },
      }));
      const text = paragraph("a".repeat(1_000));
      const tail: InputRichBlock = quoted ? { type: "blockquote", blocks: [text] } : text;
      const section = (blocks: InputRichBlock[]): InputRichBlock => ({
        type: "details",
        summary: "s".repeat(1_022),
        blocks: [{ type: "list", items: [{ blocks }] }],
      });
      const pages = splitTelegramRichBlocks([section([...photos, tail])], { textLimit: 1024 });
      expect(pages.length).toBe(2);
      expect(pages).toEqual([
        [section(photos.slice(0, 20))],
        [section([...photos.slice(20), tail])],
      ]);
    },
  );

  it.each([false, true])("keeps ten captioned photos per closed page (list: %s)", (list) => {
    const media = Array.from({ length: 21 }, (_, i): InputRichBlock => ({
      type: "photo",
      photo: { type: "photo", media: `https://example.com/${i}.jpg` },
      caption: { text: "x".repeat(260) },
    }));
    const section = (blocks: InputRichBlock[]): InputRichBlock => ({
      type: "details",
      summary: "s".repeat(30_000),
      blocks: list ? [{ type: "list", items: [{ blocks }] }] : blocks,
    });
    const pages = splitTelegramRichBlocks([section(media)]);
    expect(pages.length).toBe(3);
    expect(pages).toEqual([
      [section(media.slice(0, 10))],
      [section(media.slice(10, 20))],
      [section(media.slice(20))],
    ]);
  });

  it("preserves six closed pages when each paragraph fits under the summary", () => {
    const summary = "s".repeat(30_000);
    const blocks = Array.from({ length: 6 }, (_, index) => paragraph(String(index).repeat(2_000)));
    const chunks = splitTelegramRichBlocks([{ type: "details", summary, blocks }]);
    expect(chunks.length).toBe(6);
    expect(chunks).toEqual(blocks.map((part) => [{ type: "details", summary, blocks: [part] }]));
  });

  it.each(["collage", "slideshow"] as const)(
    "charges the %s caption only on the first page inside details",
    (type) => {
      const summary = "s".repeat(32_468);
      const caption = { text: "c".repeat(100) };
      const photo = (n: number): InputRichBlock => ({
        type: "photo",
        photo: { type: "photo", media: `https://example.com/${n}.jpg` },
        caption: { text: "x".repeat(n) },
      });
      const first = photo(100);
      const last = photo(250);
      const section = (album: InputRichBlock): InputRichBlock => ({
        type: "details",
        summary,
        blocks: [album],
      });
      const pages = splitTelegramRichBlocks([section({ type, blocks: [first, last], caption })]);
      expect(pages.map((page) => measureInputRichBlocks(page).chars)).toEqual([32_668, 32_718]);
      expect(pages).toEqual([
        [section({ type, blocks: [first], caption })],
        [section({ type, blocks: [last] })],
      ]);
    },
  );

  it("reserves the quote credit only on the last page inside details", () => {
    const summary = "s".repeat(32_468);
    const credit = "c".repeat(100);
    const first = paragraph("a".repeat(250));
    const last = paragraph("b".repeat(100));
    const section = (quote: InputRichBlock): InputRichBlock => ({
      type: "details",
      summary,
      blocks: [quote],
    });
    const pages = splitTelegramRichBlocks([
      section({ type: "blockquote", blocks: [first, last], credit }),
    ]);
    expect(pages.map((page) => measureInputRichBlocks(page).chars)).toEqual([32_718, 32_668]);
    expect(pages).toEqual([
      [section({ type: "blockquote", blocks: [first] })],
      [section({ type: "blockquote", blocks: [last], credit })],
    ]);
  });

  it("preserves closed pages when the summary is longer than twice the body", () => {
    const summary = "s".repeat(24_000);
    const first = paragraph("a".repeat(5_000));
    const last = paragraph("b".repeat(5_000));
    const wrap = (blocks: InputRichBlock[]): InputRichBlock => ({
      type: "details",
      summary,
      blocks,
    });
    expect(splitTelegramRichBlocks([wrap([first, last])])).toEqual([
      [wrap([first])],
      [wrap([last])],
    ]);
  });

  it.each(["photo", "list"] as const)(
    "keeps both details pages closed when a %s precedes two paragraphs",
    (prefix) => {
      const first: InputRichBlock =
        prefix === "photo"
          ? { type: "photo", photo: { type: "photo", media: "https://example.com/1.jpg" } }
          : { type: "list", items: [{ blocks: [paragraph("x")] }] };
      const a = paragraph("a".repeat(12_000));
      const b = paragraph("b".repeat(12_000));
      const wrap = (blocks: InputRichBlock[]): InputRichBlock => ({
        type: "details",
        summary: "s".repeat(17_000),
        blocks,
      });
      const chunks = splitTelegramRichBlocks([wrap([first, a, b])]);
      expect(chunks.map((page) => measureInputRichBlocks(page).chars)).toEqual([
        prefix === "photo" ? 29_000 : 29_001,
        29_000,
      ]);
      expect(chunks).toEqual([[wrap([first, a])], [wrap([b])]]);
    },
  );

  it("sends a nearly full summary once and uses the last available character", () => {
    const summary = "s".repeat(32_767);
    const blocks = Array.from({ length: 100 }, (_, i) => paragraph(String(i % 10)));
    const pages = splitTelegramRichBlocks([{ type: "details", summary, blocks }]);
    expect(pages.length).toBe(2);
    expect(pages).toEqual([[paragraph(summary), paragraph("0")], blocks.slice(1)]);
  });

  it("keeps a short list whole when a summary leaves only one character", () => {
    const summary = "s".repeat(32_767);
    const blocks: InputRichBlock[] = [{ type: "list", items: [{ blocks: [paragraph("ab")] }] }];
    const pages = splitTelegramRichBlocks([{ type: "details", summary, blocks }]);
    expect(pages.length).toBe(2);
    expect(pages).toEqual([[paragraph(summary)], blocks]);
  });

  it("does not repeat a nearly full summary to split one list item into tiny fragments", () => {
    const summary = "s".repeat(32_766);
    const blocks: InputRichBlock[] = [
      { type: "list", items: [{ blocks: [paragraph("abcdefgh")] }] },
    ];
    const pages = splitTelegramRichBlocks([{ type: "details", summary, blocks }]);
    expect(pages.length).toBe(2);
    expect(pages).toEqual([[paragraph(summary)], blocks]);
  });

  it("paginates plain details using the remaining local text budget", () => {
    const wrap = (text: string): InputRichBlock => ({
      type: "details",
      summary: "label",
      blocks: [paragraph(text)],
    });
    expect(splitTelegramRichBlocks([wrap("abcdef")], { textLimit: 8 })).toEqual([
      [wrap("abc")],
      [wrap("def")],
    ]);
  });

  it("counts outer summaries against Telegram's text limit when the local target is exhausted", () => {
    const photos = Array.from({ length: 21 }, (_, index): InputRichBlock => ({
      type: "photo",
      photo: { type: "photo", media: `https://example.com/${index}.jpg` },
      caption: { text: "c".repeat(1_000) },
    }));
    const wrap = (blocks: InputRichBlock[]): InputRichBlock => ({
      type: "details",
      summary: "a".repeat(90),
      blocks: [{ type: "details", summary: "b".repeat(12_679), blocks }],
    });
    const chunks = splitTelegramRichBlocks([wrap(photos)], { textLimit: 100 });

    expectBudget(chunks, "chars", 32_768);
    expect(chunks).toEqual([[wrap(photos.slice(0, 19))], [wrap(photos.slice(19))]]);
  });

  it("splits table rows and album media without duplicating captions", () => {
    const table: InputRichBlock = {
      type: "table",
      caption: "Table caption",
      cells: Array.from({ length: 6 }, (_, index) => [makeCell(`row ${index}`)]),
    };
    const collage: InputRichBlock = {
      type: "collage",
      caption: { text: "Album caption" },
      blocks: Array.from({ length: 21 }, (_, index) => ({
        type: "photo" as const,
        photo: { type: "photo" as const, media: `https://example.com/${index}.jpg` },
      })),
    };
    const tableChunks = splitTelegramRichBlocks([table], { blockLimit: 5 });
    const mediaChunks = splitTelegramRichBlocks([collage]);
    const tables = tableChunks.flat().filter((block) => block.type === "table");
    const albums = mediaChunks.flat().filter((block) => block.type === "collage");
    expectBudget(tableChunks, "blocks", 5);
    expect(tables.flatMap((part) => part.cells)).toEqual(table.cells);
    expect(tables.map((part) => part.caption).filter(Boolean)).toEqual(["Table caption"]);
    expectBudget(mediaChunks, "media", 20);
    expect(albums.flatMap((album) => album.blocks)).toEqual(collage.blocks);
    expect(albums.flatMap(({ caption }) => (caption ? [caption.text] : []))).toEqual([
      "Album caption",
    ]);
  });

  it("splits a media-heavy list item without losing mixed media, metadata, or its tail", () => {
    const media: InputRichBlock[] = Array.from({ length: 19 }, (_, index) => ({
      type: "photo",
      photo: { type: "photo", media: `https://example.com/${index}.jpg` },
    }));
    media.push(
      { type: "video", video: { type: "video", media: "https://example.com/19.mp4" } },
      { type: "audio", audio: { type: "audio", media: "https://example.com/20.mp3" } },
    );
    const metadata = { value: 7, type: "A", has_checkbox: true, is_checked: true } as const;
    const tail: InputRichBlock = { type: "paragraph", text: "after media" };
    const chunks = splitTelegramRichBlocks([
      { type: "list", items: [{ ...metadata, blocks: [...media, tail] }] },
    ]);
    const lists = chunks.flat().filter((block) => block.type === "list");

    expect(chunks.map((chunk) => measureInputRichBlocks(chunk).media)).toEqual([20, 1]);
    expect(lists.flatMap((list) => list.items).flatMap((item) => item.blocks)).toEqual([
      ...media,
      tail,
    ]);
    expect(lists.flatMap((list) => list.items).map(({ blocks: _blocks, ...item }) => item)).toEqual(
      [metadata, metadata],
    );
  });

  it("moves a gallery whole to the next rich message and preserves surrounding text order", () => {
    const photo = (index: number): InputRichBlock => ({
      type: "photo",
      photo: { type: "photo", media: `https://example.com/${index}.jpg` },
    });
    const leadingPhotos = Array.from({ length: 18 }, (_, index) => photo(index));
    const slideshow: InputRichBlock = {
      type: "slideshow",
      blocks: Array.from({ length: 5 }, (_, index) => photo(index + 18)),
    };
    const chunks = splitTelegramRichBlocks([
      ...leadingPhotos,
      { type: "paragraph", text: "between albums" },
      slideshow,
      { type: "paragraph", text: "after albums" },
    ]);

    expect(chunks).toEqual([
      [...leadingPhotos, { type: "paragraph", text: "between albums" }],
      [slideshow, { type: "paragraph", text: "after albums" }],
    ]);
  });
});

describe("rich message plan wiring", () => {
  it.each<[string, string, string]>([
    ["A\n\nB", "A\n\nB", "\n"],
    ["A\n\n\nB", "A\n\nB", "\n"],
    ["A\n \n\nB", "A\n\nB", "\n"],
    ["A\n\t\n\nB", "A\n\nB", "\n"],
    ["A&#10;&#10;&#10;B", "A\n\n\nB", "\n\n"],
    ["A&#10; &#10; &#10;B", "A\n \n \nB", "\n\n"],
    ["A&#10; &#10;&#9;&#10;B", "A\n \n\t\nB", "\n\n"],
  ])("preserves the parsed paragraph separator in %j", (markdown, parsedText, paragraphBreak) => {
    expect(markdownToIRWithMeta(markdown).ir.text).toBe(parsedText);
    const [page] = pagesFor(markdown);
    expect(page?.richMessage?.blocks).toEqual([paragraph("A"), paragraph([paragraphBreak, "B"])]);
    expect(page?.plainText).toBe(`A\n${paragraphBreak}B`);
  });

  it("preserves Markdown paragraph gaps in rich delivery and plain recovery", () => {
    const [page] = pagesFor("**A**\n\n[B](https://example.com)");
    expect(page?.plainText).toBe("A\n\nB");
    expect(page?.richMessage?.blocks).toEqual([
      paragraph({ type: "bold", text: "A" }),
      paragraph(["\n", { type: "url", text: "B", url: "https://example.com" }]),
    ]);
  });

  it("documents chunk-start separators without trimming authored native RichText", () => {
    const styledLink = (text: string): RichText => ({
      type: "bold",
      text: { type: "url", text, url: "https://example.com" },
    });
    const continuation: RichText = ["\n", styledLink("BC")];
    const plans = [
      buildTelegramRichMarkdownPlan("A\n\n**[BC](https://example.com)**"),
      buildTelegramRichBlocksPlan([paragraph("A"), paragraph(continuation)]),
    ];
    for (const plan of plans) {
      const original = structuredClone(plan.richMessage.blocks);
      const chunks = splitTelegramRichMessageTextChunks({ plan, textLimit: 2 });
      expect(chunks.map((chunk) => chunk.plainText)).toEqual(["A", "\nB", "C"]);
      expect(chunks.slice(1).map((chunk) => chunk.richMessage.blocks)).toEqual([
        [paragraph(["\n", styledLink("B")])],
        [paragraph(styledLink("C"))],
      ]);
      expect(plan.richMessage.blocks).toEqual(original);
      expectBudget(
        chunks.map((chunk) => chunk.richMessage.blocks),
        "chars",
        2,
      );
    }
  });

  it("preserves media sources beyond HTML depth 61", () => {
    const text =
      "<details><summary>s</summary>".repeat(61) +
      '<img src="https://example.com/a.jpg"/>' +
      '<video src="https://example.com/a.mp4"></video>' +
      '<audio src="https://example.com/a.mp3"></audio>' +
      "</details>".repeat(61);
    const pages = pagesFor(text);
    const delivered = pages.map((page) => page.plainText).join("");
    expect(delivered).toContain("https://example.com/a.jpg");
    expect(delivered).toContain("https://example.com/a.mp4");
    expect(delivered).toContain("https://example.com/a.mp3");
  });

  it("delivers deeply nested details with readable text beyond the rich depth budget", () => {
    const depth = 5000;
    const text =
      "<details><summary>s</summary>".repeat(depth) + "leaf" + "</details>".repeat(depth);
    const pages = pagesFor(text);
    expect(pageText(pages)).toBe("s".repeat(depth) + "leaf");
    expect(pages[0]?.richMessage?.blocks[0]?.type).toBe("details");
    expectBudget(pageBlocks(pages), "nesting", 15);
  });

  it("bounds caller-supplied blocks and inline arrays before planning delivery", () => {
    let text: RichText = "leaf";
    let block: InputRichBlock = paragraph("body");
    for (let depth = 0; depth < 5000; depth += 1) {
      text = [{ type: "bold", text }];
      block = { type: "details", summary: "s", blocks: [block] };
    }
    const pages = planTelegramTextDeliveryPages({
      text: "",
      maxChars: 32_768,
      richMessages: true,
      richMessage: { blocks: [paragraph(text), block] },
    });
    expect(pageText(pages)).toBe("leaf" + "s".repeat(5000) + "body");
    expectBudget(pageBlocks(pages), "nesting", 15);
  });

  it("preserves ordinary ordered lists across recursive block chunks", () => {
    const text = Array.from({ length: 250 }, (_, index) => `${index + 1}. item ${index + 1}`).join(
      "\n",
    );

    const chunks = pagesFor(text);
    const lists = chunks
      .flatMap((chunk) => chunk.richMessage?.blocks ?? [])
      .filter((block) => block.type === "list");

    expect(chunks.length).toBeGreaterThan(1);
    expectBudget(pageBlocks(chunks), "blocks", 500);
    expect(lists.flatMap((list) => list.items).map((item) => item.value)).toEqual(
      Array.from({ length: 250 }, (_, index) => index + 1),
    );
    expect(chunks.flatMap((chunk) => chunk.degradationReasons ?? [])).toEqual([]);
  });

  it("applies the document-level skip flag to every chunk", () => {
    const chunks = pagesFor(
      `see README.md for details\n\n${"filler ".repeat(20)}\n\nping owner@example.com`,
      80,
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.richMessage?.skip_entity_detection === true)).toBe(true);
  });

  it("sends readable source text when markdown projects to zero blocks", () => {
    const chunks = pagesFor("[ref]: https://example.com");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.plainText).toContain("example.com");
  });

  it("keeps raw-block entity detection page-local and reports degradation once", () => {
    const pages = planTelegramTextDeliveryPages({
      text: "source text is not the rich-block projection",
      maxChars: 20,
      richMessages: true,
      richMessage: {
        blocks: [paragraph("README.md"), paragraph("owner@example.com")],
      },
      degradationReasons: ["list-limit"],
    });
    expect(pages.map((page) => page.plainText)).toEqual(["README.md", "owner@example.com"]);
    expect(pages.map((page) => page.richMessage?.skip_entity_detection)).toEqual([undefined, true]);
    expect(pages.map((page) => page.degradationReasons)).toEqual([["list-limit"], undefined]);
  });
});
