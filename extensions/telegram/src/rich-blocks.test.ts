import { markdownToIRWithMeta } from "openclaw/plugin-sdk/text-chunking";
import { describe, expect, it } from "vitest";
import { markdownToTelegramHtml } from "./format.js";
import {
  inputRichBlocksToPlainText,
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
  const table = "| A | B |\n|---|---|\n| 1 | 2 |";
  it.each([
    [table, "**1.** First\nPlain tail."],
    [table, "# Heading"],
    [table, "- Item"],
    ["- Item 1\n- Item 2", "**Section 2**\n- Item A\n- Item B"],
    ["1. One\n2. Two", "• Bullet A"],
    ["- Item 1", "**1.** Q1\n**2.** Q2"],
    ["- `inline\ncode`", "Outside"],
    ["| A |\n---\n| 1 |", "Outside"],
    ["- Item 1\n  continuation", "Plain tail."],
  ])("ends %s before %s even without a blank line", (before, after) => {
    const separated = markdownToTelegramRichBlocks(before + "\n\n" + after);
    expect(markdownToTelegramRichBlocks(before + "\n" + after)).toEqual(separated);
  });

  it("separates repeated tables without treating the one-column delimiter as prose", () => {
    const single = "| A |\n---\n| 1 |";
    const source = [table, "First", single, "Second"].join("\r\n");
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}],
          [{}, {}],
        ],
      },
      paragraph("First"),
      { type: "table", cells: [[{}], [{ text: "1" }]] },
      paragraph("Second"),
    ]);
  });

  it("keeps pipe-bearing rows and releases only the pipe-less tail", () => {
    const source = table + "\n3\\|4 | 5\n6 | 7\nPlain tail.";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}],
          [{ text: "1" }, { text: "2" }],
          [{ text: "3|4" }, { text: "5" }],
          [{ text: "6" }, { text: "7" }],
        ],
      },
      paragraph("Plain tail."),
    ]);
  });

  it("keeps indented content, adjacent lists and non-interrupting numbers distinct", () => {
    const source = "Some text:\n2. Item\nStill prose\n- First\n  continuation\n- Second\n2. Next";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      paragraph("Some text:\n2. Item\nStill prose"),
      {
        type: "list",
        items: [{ blocks: [paragraph("First\ncontinuation")] }, { blocks: [paragraph("Second")] }],
      },
      { type: "list", items: [{ value: 2, blocks: [paragraph("Next")] }] },
    ]);
  });

  it("leaves apparent boundaries inside fenced code and legacy HTML alone", () => {
    const source = table + "\nPlain tail.\n- Item\n**Section**";
    expect(markdownToTelegramRichBlocks("~~~\n" + source + "\n~~~").blocks).toEqual([
      { type: "pre", text: source },
    ]);
    expect(markdownToTelegramHtml(source)).toBe(table + "\nPlain tail.\n\n• Item\n<b>Section</b>");
  });

  it("resumes ordered siblings after an unindented note", () => {
    const source = "1. Step 1\nNote\n2. Step 2\n3. Step 3";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ value: 1, blocks: [paragraph("Step 1")] }] },
      paragraph("Note"),
      {
        type: "list",
        items: [
          { value: 2, blocks: [paragraph("Step 2")] },
          { value: 3, blocks: [paragraph("Step 3")] },
        ],
      },
    ]);
  });

  it("keeps a tight nested bullet under its ordered parent", () => {
    expect(markdownToTelegramRichBlocks("1. Parent\n   - Child\n2. Next").blocks).toMatchObject([
      {
        type: "list",
        items: [
          {
            value: 1,
            blocks: [
              paragraph("Parent"),
              { type: "list", items: [{ blocks: [paragraph("Child")] }] },
            ],
          },
          { value: 2, blocks: [paragraph("Next")] },
        ],
      },
    ]);
  });

  it.each(["1. Para\n\n   Para 2", "- Parent\n\n  - Child\n\n    Para 2"])(
    "ends a loose item after %s",
    (item) => {
      expect(markdownToTelegramRichBlocks(item + "\n**Heading**").blocks).toEqual([
        ...markdownToTelegramRichBlocks(item).blocks,
        paragraph({ type: "bold", text: "Heading" }),
      ]);
    },
  );

  it("isolates a list, a fenced example and following prose", () => {
    const source = "- Before\n~~~\n| a |\n|---|\n- x\n~~~\n  First\nSecond";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      { type: "list", items: [{ blocks: [paragraph("Before")] }] },
      { type: "pre", text: "| a |\n|---|\n- x" },
      paragraph("First\nSecond"),
    ]);
  });

  it.each(["- - -", "* * *"])("does not open a list at the thematic break %s", (rule) => {
    expect(markdownToTelegramRichBlocks(rule + "\n  First\nSecond").blocks).toEqual([
      paragraph("───"),
      paragraph(["\n", "First\nSecond"]),
    ]);
  });

  it.each(["> a | b\ncontinued", "- `a | b`\n  continued"])("ends the table before %s", (next) => {
    expect(markdownToTelegramRichBlocks(table + "\n" + next).blocks).toEqual([
      ...markdownToTelegramRichBlocks(table).blocks,
      ...markdownToTelegramRichBlocks(next).blocks,
    ]);
  });

  it.each(["block", "bullets", "code"] as const)(
    "ends %s tables in rich and legacy output",
    (tableMode) => {
      const source = table + "\nTail";
      const separated = table + "\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(separated, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(separated, { tableMode }),
      );
    },
  );

  it("does not normalize pipe text with tables off", () => {
    const source = table + "\nTail";
    expect(markdownToTelegramRichBlocks(source, { tableMode: "off" }).blocks).toEqual([
      paragraph(source),
    ]);
    expect(markdownToTelegramHtml(source, { tableMode: "off" })).toBe(source);
  });

  it.each([
    ["details", "<details><summary>Title</summary>"],
    ["blockquote", "<blockquote expandable>"],
  ])("keeps the table and list tails inside the %s body", (type, open) => {
    const source = open + "\n\n" + table + "\nTail\n\n- Item\n**Next**\n\n</" + type + ">";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type,
        blocks: [
          { type: "table" },
          paragraph("Tail"),
          paragraph(["\n", "• Item"]),
          paragraph(["\n", { type: "bold", text: "Next" }]),
        ],
      },
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "preserves quoted %s table boundaries and rejects invalid headers",
    (tableMode) => {
      const quoted = "> " + table.replaceAll("\n", "\n> ");
      const invalid = "A | B\n---|---|---\nTail";
      const render = (text: string) => [
        markdownToTelegramRichBlocks(text, { tableMode }),
        markdownToTelegramHtml(text, { tableMode }),
      ];
      expect(render(quoted + "\n> Tail")).toEqual(render(quoted + "\n>\n> Tail"));
      expect(render(invalid)).toMatchObject([{ blocks: [paragraph(invalid)] }, invalid]);
    },
  );

  it.each(["Use \\| to escape a pipe.", "Result: ||hidden||", "Use `a | b` here."])(
    "keeps inline pipes in prose: %s",
    (tail) => {
      expect(markdownToTelegramRichBlocks(table + "\n" + tail).blocks).toEqual([
        ...markdownToTelegramRichBlocks(table).blocks,
        ...markdownToTelegramRichBlocks(tail).blocks,
      ]);
    },
  );

  it.each([
    "- **Build\nstatus**",
    "- [Open\nreport](https://example.test)",
    "- Parent\n\n  - **Build\nstatus**",
    '- [Open](https://example.test/\n"title")',
    "- ||Build\nstatus||",
  ])("preserves multiline item formatting in %s", (item) => {
    expect(markdownToTelegramRichBlocks(item + "\nOutside").blocks).toEqual([
      ...markdownToTelegramRichBlocks(item).blocks,
      paragraph("Outside"),
    ]);
  });

  it.each([
    "Tail\n`inline\ncode`",
    "`inline\ncode`\nTail",
    'Tail\n[Open](https://example.test/\n"title")',
  ])("does not move the list boundary when the tail collapses a newline: %s", (tail) => {
    expect(markdownToTelegramRichBlocks("- First\n" + tail)).toEqual(
      markdownToTelegramRichBlocks("- First\n\n" + tail),
    );
  });

  it.each(["- First", "1. First", table.replaceAll("\n", "\n> ")])(
    "keeps a compactly quoted tail beside %s",
    (body) => {
      const source = "> " + body;
      expect(markdownToTelegramRichBlocks(source + "\n>Tail").blocks).toEqual(
        markdownToTelegramRichBlocks(source + "\n>\n> Tail").blocks,
      );
    },
  );

  it.each([
    ["A|B|C|D\n---|---|---|---", "Result: ||hidden||"],
    ["A|B|C\n---|---|---", "||hidden||"],
  ])("does not count spoiler delimiters as empty cells in %s", (header, tail) => {
    expect(markdownToTelegramRichBlocks(header + "\n" + tail)).toEqual(
      markdownToTelegramRichBlocks(header + "\n\n" + tail),
    );
  });

  it("resumes a numbered list after a note on a bullet item", () => {
    expect(markdownToTelegramRichBlocks("- First\nNote\n2. Second").blocks).toMatchObject([
      { type: "list" },
      paragraph("Note"),
      { type: "list", items: [{ value: 2, blocks: [paragraph("Second")] }] },
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "preserves empty cells in compact %s rows",
    (tableMode) => {
      const header = "A|B|C|D|E\n---|---|---|---|---\n";
      const source = header + "North||12||OK\nTail";
      const explicit = header + "| North | | 12 | | OK |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each(["[Open](\nhttps://example.test)", "[Open](\nhttps://example.test\n)"])(
    "releases the complete multiline link %s",
    (tail) => {
      expect(markdownToTelegramRichBlocks("- First\n" + tail).blocks).toEqual([
        { type: "list", items: [{ blocks: [paragraph("First")] }] },
        paragraph({ type: "url", text: "Open", url: "https://example.test" }),
      ]);
    },
  );

  it("preserves quote continuation indented inside a list item", () => {
    expect(markdownToTelegramRichBlocks("- > first\n  > second").blocks).toEqual([
      {
        type: "list",
        items: [{ blocks: [{ type: "blockquote", blocks: [paragraph("first\nsecond")] }] }],
      },
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "keeps spaced empty cells but releases a styled spoiler in %s mode",
    (tableMode) => {
      const header = "A|B|C|D|E\n---|---|---|---|---\n";
      const source = header + "North || 12 || OK\nResult: **||hidden||**";
      const explicit = header + "| North | | 12 | | OK |\n\nResult: **||hidden||**";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each(["||", "~~"])("never pairs %s across a heading", (mark) => {
    const item = "- A " + mark + " B";
    const tail = "Tail\n# C " + mark + " D";
    expect(markdownToTelegramRichBlocks(item + "\n" + tail)).toEqual(
      markdownToTelegramRichBlocks(item + "\n\n" + tail),
    );
  });

  it.each(["Status:||hidden||", "Read [A | B](https://example.test)", "Use <b>A | B</b>"])(
    "keeps %s as formatted prose after a table",
    (tail) => {
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const source = table + "\n" + tail;
        const explicit = table + "\n\n" + tail;
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it.each(["<b>Build\nstatus</b>", '<a href="https://example.test">Open\nreport</a>'])(
    "keeps a multiline HTML span inside its list item: %s",
    (label) => {
      expect(markdownToTelegramRichBlocks("- " + label + "\nOutside").blocks).toEqual([
        ...markdownToTelegramRichBlocks("- " + label).blocks,
        paragraph("Outside"),
      ]);
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "distinguishes formatted cells from a prose spoiler in %s mode",
    (tableMode) => {
      const header = "A|B|C|D|E\n---|---|---|---|---\n";
      const source =
        header + "**North**||12||OK\n**South** || 13 || **Ready**\nResult: ||hidden|| today.";
      const explicit =
        header +
        "| **North** | | 12 | | OK |\n| **South** | | 13 | | **Ready** |\n\nResult: ||hidden|| today.";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each([
    ["- Use ~~ for strikethrough", "Outside also mentions ~~"],
    ["- A ~~ B", "Tail ~~ C"],
    ["- ~~first\nsecond~~", "Outside"],
  ])("respects actual strikethrough formatting in %s", (item, tail) => {
    expect(markdownToTelegramRichBlocks(item + "\n" + tail)).toEqual(
      markdownToTelegramRichBlocks(item + "\n\n" + tail),
    );
  });

  it.each(["block", "code", "bullets"] as const)(
    "retains document context for %s tables",
    (tableMode) => {
      for (const [before, after] of [
        ["A|B|C|D|E\n---|---|---|---|---", "Result: ||hidden||."],
        [table, "Read [A | B][doc].\n\n[doc]: https://example.test"],
        ["10. Report\n\n    |A|B|\n    |---|---|\n    |1|2|", "    Tail"],
      ] as const) {
        const source = before + "\n" + after;
        const explicit = before + "\n\n" + after;
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "keeps a completely empty row in %s tables",
    (tableMode) => {
      const header = "|A|B|C|\n|---|---|---|\n";
      const source = header + "||||\nTail";
      const explicit = header + "| | | |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each([table, "- Item"])("recognizes CR-only line endings after %s", (before) => {
    const source = before.replaceAll("\n", "\r") + "\rTail";
    expect(markdownToTelegramRichBlocks(source)).toEqual(
      markdownToTelegramRichBlocks(before + "\n\nTail"),
    );
  });

  it("keeps all four reported trailing lines outside a four-column table", () => {
    const header = "A|B|C|D\n---|---|---|---\n";
    const tail = "**1.** First\n**2.** Second\n**3.** Third\nPlain tail.";
    const result = markdownToTelegramRichBlocks(header + "1|2|3|4\n".repeat(4) + tail);
    expect(result.blocks).toMatchObject([
      { type: "table", cells: Array.from({ length: 5 }, () => [{}, {}, {}, {}]) },
      ...markdownToTelegramRichBlocks(tail).blocks,
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "keeps empty edge cells in %s tables",
    (tableMode) => {
      const header = "A|B|C|D\n---|---|---|---\n";
      const source = header + "North || 12 ||\n|| 34 || South\nTail";
      const explicit = header + "| North | | 12 | |\n| | 34 | | South |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it("keeps a spoiler spanning a link label and its following line inside the item", () => {
    const result = markdownToTelegramRichBlocks("- [A ||B](https://example.test)\nC||\nOutside");
    expect(result.blocks).toEqual([
      {
        type: "list",
        items: [
          {
            blocks: [
              paragraph([
                {
                  type: "url",
                  url: "https://example.test",
                  text: ["A ", { type: "spoiler", text: "B" }],
                },
                { type: "spoiler", text: "\nC" },
              ]),
            ],
          },
        ],
      },
      paragraph("Outside"),
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "preserves formatting on both sides of empty %s cells",
    (tableMode) => {
      const header = "A|B|C|D|E\n---|---|---|---|---\n";
      const source = header + "**North**||12||**OK**\nTail";
      const explicit = header + "| **North** | | 12 | | **OK** |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it("keeps outer HTML ownership after the inner tag of the same name closes", () => {
    const item = "- <b>Build <b>green</b>\nstatus</b>";
    expect(markdownToTelegramRichBlocks(item + "\nOutside").blocks).toEqual([
      ...markdownToTelegramRichBlocks(item.replace("\n", "\n  ")).blocks,
      paragraph("Outside"),
    ]);
  });

  it.each(["\\", "  "])("preserves a hard break with %j before releasing list prose", (marker) => {
    const source = "- First" + marker + "\nsecond\nOutside";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      { type: "list", items: [{ blocks: [paragraph("First\nsecond")] }] },
      paragraph("Outside"),
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "keeps a short %s row before a full-width row",
    (tableMode) => {
      const header = "A|B|C|D|E|F\n---|---|---|---|---|---\n";
      const source = header + "North||12||OK\n1|2|3|4|5|6\nTail";
      const explicit = header + "| North | | 12 | | OK | |\n1|2|3|4|5|6\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "releases multiline spoiler text from %s tables",
    (tableMode) => {
      const tail = "Result: ||Build\nstatus||";
      const source = table + "\n" + tail;
      const explicit = table + "\n\n" + tail;
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it("removes only the outer quote prefix when finding a list tail", () => {
    const source = "> - > first\n>   > second\n> Tail";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      {
        type: "blockquote",
        blocks: [
          { type: "list", items: [{ blocks: [paragraph("first\nsecond")] }] },
          paragraph("Tail"),
        ],
      },
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "does not pair empty cells across %s rows",
    (tableMode) => {
      const header = "A|B|C|D\n---|---|---|---\n";
      const source = header + "||12|OK|Yes|\n|23|45|67||\nTail";
      const explicit = header + "| |12|OK|Yes|\n|23|45|67| |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it("keeps a leading triple-backtick inline code span in its table cell", () => {
    const source = "A|B\n---|---\n```a`b``` | OK\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: { type: "code", text: "a`b" } }, { text: "OK" }],
        ],
      },
      paragraph("Tail"),
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "keeps %s tables starting at a list marker inside that item",
    (tableMode) => {
      const source = "- " + table.replaceAll("\n", "\n  ");
      expect(markdownToTelegramRichBlocks(source + "\n  Tail", { tableMode })).toEqual(
        markdownToTelegramRichBlocks(source + "\n\n  Tail", { tableMode }),
      );
      expect(markdownToTelegramHtml(source + "\n  Tail", { tableMode })).toEqual(
        markdownToTelegramHtml(source + "\n\n  Tail", { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "prevents inline markup from crossing %s table rows",
    (tableMode) => {
      const start = "| A | B |\n|---|---|\n| open ~~text | 1 |\n";
      const end = "| tail~~ done | 3 |\n";
      const source = start + "west | 2\n" + end + "Tail";
      const explicit = start + "| west | 2 |\n" + end + "\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
      if (tableMode === "block") {
        expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
          {
            type: "table",
            cells: [
              [{}, {}],
              [{}, {}],
              [{ text: "west" }, { text: "2" }],
              [{}, {}],
            ],
          },
          paragraph("Tail"),
        ]);
      }
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "treats glob stars in different %s rows as literals",
    (tableMode) => {
      const header = "Pattern|Action\n---|---\n";
      const source = header + "*foo|include\nbar*|exclude\nTail";
      const explicit = header + "| *foo | include |\n| bar* | exclude |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it("does not let unmatched inline HTML in different rows hide intervening cells", () => {
    const source = "A|B\n---|---\n| <b>open | 1 |\nwest | 2\n| tail</b> done | 3 |\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}],
          [{}, {}],
          [{ text: "west" }, { text: "2" }],
          [{}, {}],
        ],
      },
      paragraph("Tail"),
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "preserves glob cells and a following multiline link in %s mode",
    (tableMode) => {
      const header = "Source|Destination\n---|---\n";
      const row = "*.jpg | archive/*";
      const tail = "[Open | report](\nhttps://example.test)";
      const source = header + row + "\n" + tail;
      const explicit = header + "| " + row + " |\n\n" + tail;
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each([1, 4])("retains parsed numbering after releasing a note from item %i", (start) => {
    const source = start + ". First\nNote\n1. Second\n1. Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ value: start }] },
      paragraph("Note"),
      { type: "list", items: [{ value: start + 1 }, { value: start + 2 }] },
    ]);
  });

  it("does not manufacture a table by dedenting a delimiter", () => {
    const source = " A | B\n    --- | ---\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      paragraph("A | B\n--- | ---\nTail"),
    ]);
  });

  it("keeps a quoted table and tail in one quote under a two-digit item", () => {
    const source = "10. Parent\n\n    > A | B\n    > --- | ---\n    > 1 | 2\n    > Tail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "list",
        items: [
          {
            value: 10,
            blocks: [
              paragraph("Parent"),
              { type: "blockquote", blocks: [{ type: "table" }, paragraph("Tail")] },
            ],
          },
        ],
      },
    ]);
  });

  it("retains a nested child when the resumed ordinal grows a digit", () => {
    const source = "9. First\nNote\n1. Next\n   - Child\n1. End";
    const result = markdownToTelegramRichBlocks(source);
    expect(result.blocks).toMatchObject([
      { type: "list", items: [{ value: 9 }] },
      paragraph("Note"),
      {
        type: "list",
        items: [
          {
            value: 10,
            blocks: [
              paragraph("Next"),
              { type: "list", items: [{ blocks: [paragraph("Child")] }] },
            ],
          },
          { value: 11 },
        ],
      },
    ]);
    expect(result.plainText).toContain("10. Next");
  });

  it("keeps a nested bullet under a resumed zero-padded marker", () => {
    const source = "1. First\nNote\n02. Next\n\n       - Child\n3. End";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ value: 1 }] },
      paragraph("Note"),
      {
        type: "list",
        items: [
          {
            value: 2,
            blocks: [
              paragraph("Next"),
              { type: "list", items: [{ blocks: [paragraph("Child")] }] },
            ],
          },
          { value: 3 },
        ],
      },
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "preserves an unmatched double pipe between styled %s cells",
    (tableMode) => {
      const header = "A|B|C\n---|---|---\n";
      const source = header + "**West||Open**\nNorth|42|Ready\nTail";
      const explicit = header + "| **West | | Open** |\nNorth|42|Ready\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "prevents links and code from consuming independent %s rows",
    (tableMode) => {
      for (const [rows, framed] of [
        [
          "Stable|0\n[docs | 1\nhere](https://example.test) | 2",
          "| Stable | 0 |\n| [docs | 1 |\n| here](https://example.test) | 2 |",
        ],
        [
          "+|plus\n`|backtick\nx|letter\n`|backtick",
          "| + | plus |\n| ` | backtick |\n| x | letter |\n| ` | backtick |",
        ],
      ] as const) {
        const header = "Token|Meaning\n---|---\n";
        const source = header + rows + "\nTail";
        const explicit = header + framed + "\n\nTail";
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it("retains a CJK-friendly italic span across a newline", () => {
    const source = "- 前*斜\n体：*后\nOutside";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      {
        type: "list",
        items: [{ blocks: [paragraph(["前", { type: "italic", text: "斜\n体：" }, "后"])] }],
      },
      paragraph("Outside"),
    ]);
  });

  it("retains tab-indented code when a resumed list reaches ten", () => {
    const source = "9. First\nNote\n1. Next\n\n\t   literal\n1. End";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ value: 9 }] },
      paragraph("Note"),
      {
        type: "list",
        items: [
          { value: 10, blocks: [paragraph("Next"), { type: "pre", text: "literal" }] },
          { value: 11 },
        ],
      },
    ]);
  });

  it("does not shift a multiline section into a list after collapsed inline code", () => {
    const item = "- `a\nb`";
    const tail = "**Section\nTwo**\nTail";
    expect(markdownToTelegramRichBlocks(item + "\n" + tail)).toEqual(
      markdownToTelegramRichBlocks(item + "\n\n" + tail),
    );
  });

  it.each(["block", "code", "bullets"] as const)(
    "keeps a literal backtick cell before %s table prose with code",
    (tableMode) => {
      const header = "Token|Meaning\n---|---\n+|plus\n";
      const source = header + "`|backtick\nUse `code` here.";
      const explicit = header + "| ` | backtick |\n\nUse `code` here.";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it("does not grow continuation indentation when the marker tab already absorbs a digit", () => {
    const source = "9. First\nNote\n1.\tNext\n\n        literal\n1. End";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ value: 9 }] },
      paragraph("Note"),
      {
        type: "list",
        items: [
          { value: 10, blocks: [paragraph("Next"), { type: "pre", text: "literal" }] },
          { value: 11 },
        ],
      },
    ]);
  });

  it.each(["block", "code", "bullets"] as const)(
    "recognizes a delimiter only after a %s table header",
    (tableMode) => {
      const tail = ":--:\nPlain tail.";
      expect(markdownToTelegramRichBlocks(table + "\n" + tail, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(table + "\n\n" + tail, { tableMode }),
      );
      expect(markdownToTelegramHtml(table + "\n" + tail, { tableMode })).toEqual(
        markdownToTelegramHtml(table + "\n\n" + tail, { tableMode }),
      );
    },
  );

  it("preserves multiline preformatted HTML in a rich list", () => {
    expect(markdownToTelegramRichBlocks("- <pre>alpha\nbeta</pre>\nOutside").blocks).toEqual([
      { type: "list", items: [{ blocks: [{ type: "pre", text: "alpha\nbeta" }] }] },
      paragraph("Outside"),
    ]);
  });

  it("keeps implicit ordinals beyond the Markdown marker limit", () => {
    const result = markdownToTelegramRichBlocks("999999999. First\nNote\n1. Next");
    expect(result.blocks).toMatchObject([
      { type: "list", items: [{ value: 999999999 }] },
      paragraph("Note"),
      { type: "list", items: [{ value: 1000000000, blocks: [paragraph("Next")] }] },
    ]);
    expect(result.plainText).toContain("1000000000. Next");
  });

  it.each(["Use `a | b\nc` here.", "结果: ||完成||。", "Result: ||A | B||"])(
    "protects table-adjacent inline content: %s",
    (tail) => {
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const source = table + "\n" + tail;
        const explicit = table + "\n\n" + tail;
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it("keeps resumed ordinals when a deep list forces flattening", () => {
    const deep = Array.from({ length: 16 }, (_, i) => "> " + "  ".repeat(i) + "- nested").join(
      "\n",
    );
    const result = markdownToTelegramRichBlocks("9. First\nNote\n1. **Next**\n\n" + deep);
    expect(result.degradationReasons).toContain("list-limit");
    expect(result.plainText).toContain("10. Next");
    expect(inputRichBlocksToPlainText(result.blocks)).toContain("10. Next");
    expect(JSON.stringify(result.blocks)).toContain('"type":"bold","text":"Next"');
  });

  it.each(["block", "code", "bullets"] as const)(
    "retains linked cells flanking empty %s cells",
    (tableMode) => {
      const start = "A|B|C|D|E\n---|---|---|---|---\n";
      const source = start + "[West](https://example.test)||12||[OK](https://example.test)\nTail";
      const explicit =
        start + "| [West](https://example.test) | | 12 | | [OK](https://example.test) |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "protects each pipe in multiline code after a %s table",
    (tableMode) => {
      const tail = "Use `a | b\nc | d` here.";
      expect(markdownToTelegramRichBlocks(table + "\n" + tail, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(table + "\n\n" + tail, { tableMode }),
      );
      expect(markdownToTelegramHtml(table + "\n" + tail, { tableMode })).toEqual(
        markdownToTelegramHtml(table + "\n\n" + tail, { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "keeps two complete %s rows with one empty cell each",
    (tableMode) => {
      const header = "A|B|C\n---|---|---\n";
      const source = header + "North ||Open\nSouth|| West\n| 1 | 2 | 3 |\nTail";
      const explicit = header + "| North | | Open |\n| South | | West |\n| 1 | 2 | 3 |\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "releases an entire multiline HTML span from %s tables",
    (tableMode) => {
      const tail = "<b>A | B\nC</b>";
      expect(markdownToTelegramRichBlocks(table + "\n" + tail, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(table + "\n\n" + tail, { tableMode }),
      );
      expect(markdownToTelegramHtml(table + "\n" + tail, { tableMode })).toEqual(
        markdownToTelegramHtml(table + "\n\n" + tail, { tableMode }),
      );
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "preserves literal delimiters in %s cells",
    (tableMode) => {
      for (const [header, rows, framed, tail] of [
        [
          "Name|Symbol\n---|---",
          "Open|`\nPlus|+\nClose|`",
          "| Open | ` |\n| Plus | + |\n| Close | ` |",
          "Tail",
        ],
        ["A|B\n---|---", "`|backtick", "| ` | backtick |", "Use ` as a literal character."],
        [
          "A|B|C|D|E\n---|---|---|---|---",
          "1|2|3|4|5\n—||12||—\n6|7|8|9|10",
          "1|2|3|4|5\n| — | | 12 | | — |\n6|7|8|9|10",
          "Tail",
        ],
      ] as const) {
        const source = [header, rows, tail].join("\n");
        const explicit = [header, framed, "", tail].join("\n");
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it("keeps a separated spoiler between dashes outside a table", () => {
    expect(markdownToTelegramRichBlocks(table + "\n\n—||12||—").blocks).toMatchObject([
      { type: "table" },
      paragraph(["—", { type: "spoiler", text: "12" }, "—"]),
    ]);
  });

  it("releases a section after a newly exposed list in the same pass", () => {
    const source = "- First\nNote\n  - Second\n**Section**\n  - Third";
    const list = (text: string) => ({ type: "list", items: [{ blocks: [paragraph(text)] }] });
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      list("First"),
      paragraph("Note"),
      list("Second"),
      paragraph({ type: "bold", text: "Section" }),
      list("Third"),
    ]);
  });

  it("does not pair tags printed inside separate code examples", () => {
    const source =
      "- Type <code><b></code>\n**Section 2**\nThen type <code></b></code>\n- Next item";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      { type: "list", items: [{ blocks: [paragraph(["Type ", { type: "code", text: "<b>" }])] }] },
      paragraph([
        { type: "bold", text: "Section 2" },
        "\nThen type ",
        { type: "code", text: "</b>" },
      ]),
      { type: "list", items: [{ blocks: [paragraph("Next item")] }] },
    ]);
  });

  it.each(
    [
      [
        ["Meaning", "Example"],
        ["Open", "<b>"],
        ["West", "2"],
        ["Close", "</b>"],
      ],
      [
        ["A", "B"],
        ["normal", "0"],
        ["foo`bar", "1"],
        ["middle", "2"],
        ["last", "a`b"],
      ],
    ].map((rows) => ({ rows })),
  )("does not join cells in different rows: $rows", ({ rows }) => {
    const lines = rows.map((row) => row.join("|"));
    lines.splice(1, 0, "---|---");
    const source = [...lines, "Tail"].join("\n");
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "table", cells: rows.map((row) => row.map((text) => ({ text }))) },
      paragraph("Tail"),
    ]);
    const separated = [...lines, "", "Tail"].join("\n");
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const html = markdownToTelegramHtml(source, { tableMode });
      expect(html).toEqual(markdownToTelegramHtml(separated, { tableMode }));
      expect(html).toMatch(/Tail$/u);
      expect(markdownToTelegramRichBlocks(source, { tableMode }).blocks.at(-1)).toEqual(
        tableMode === "bullets" ? paragraph(["\n", "Tail"]) : paragraph("Tail"),
      );
    }
  });

  it("checks the parent paragraph after returning from a nested list", () => {
    const source = "- Parent\n  - Child\n\n  Back at parent level\n**Section**\n- Next";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      {
        type: "list",
        items: [
          {
            blocks: [
              paragraph("Parent"),
              { type: "list", items: [{ blocks: [paragraph("Child")] }] },
              paragraph("Back at parent level"),
            ],
          },
        ],
      },
      paragraph({ type: "bold", text: "Section" }),
      { type: "list", items: [{ blocks: [paragraph("Next")] }] },
    ]);
  });

  it("preserves framed rows between an HTML example and a closing tag in prose", () => {
    const rows = "Name|Example\n---|---\nOpen|<b>\n| West | 2 |\n| East | 3 |";
    const tail = "Close with </b>.";
    const source = rows + "\n" + tail;
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Name" }, { text: "Example" }],
          [{ text: "Open" }, { text: "<b>" }],
          [{ text: "West" }, { text: "2" }],
          [{ text: "East" }, { text: "3" }],
        ],
      },
      paragraph(tail),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const separated = rows + "\n\n" + tail;
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(separated, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(separated, { tableMode }),
      );
    }
  });

  it("preserves the delimiter in a second table that starts a quote", () => {
    const tables = "A|B\n---|---\n1|2\n> | C |\n> ---\n> | D |";
    const source = tables + "\n> Tail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      {
        type: "blockquote",
        blocks: [{ type: "table", cells: [[{ text: "C" }], [{ text: "D" }]] }, paragraph("Tail")],
      },
    ]);
    for (const tableMode of ["block", "bullets", "code"] as const) {
      const explicit = tables + "\n>\n> Tail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("retains compact empty cells between literal globs in other rows", () => {
    const source =
      "Pattern|Region|Count|Owner|Status\n---|---|---|---|---\n*foo|East|10|Alice|Open\nNorth||12||OK\nbar*|West|14|Bob|Closed\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [
            { text: "Pattern" },
            { text: "Region" },
            { text: "Count" },
            { text: "Owner" },
            { text: "Status" },
          ],
          [{ text: "*foo" }, { text: "East" }, { text: "10" }, { text: "Alice" }, { text: "Open" }],
          [{ text: "North" }, {}, { text: "12" }, {}, { text: "OK" }],
          [{ text: "bar*" }, { text: "West" }, { text: "14" }, { text: "Bob" }, { text: "Closed" }],
        ],
      },
      paragraph("Tail"),
    ]);
  });

  it("resumes nested ordered siblings exposed by an unindented section", () => {
    const source = "- Parent\n  1. First\n**Section**\n  2. Second\n  3. Third";
    const numbered = (value: number, text: string) => ({
      value,
      type: "1",
      blocks: [paragraph(text)],
    });
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      {
        type: "list",
        items: [{ blocks: [paragraph("Parent"), { type: "list", items: [numbered(1, "First")] }] }],
      },
      paragraph({ type: "bold", text: "Section" }),
      { type: "list", items: [numbered(2, "Second"), numbered(3, "Third")] },
    ]);
  });

  it.each(["Result: ||hidden||🚀", "Result: 🚀||hidden||"])(
    "uses a whole Unicode symbol at the spoiler boundary in %s",
    (tail) => {
      const expected = tail.startsWith("Result: 🚀")
        ? ["Result: 🚀", { type: "spoiler", text: "hidden" }]
        : ["Result: ", { type: "spoiler", text: "hidden" }, "🚀"];
      expect(markdownToTelegramRichBlocks(table + "\n" + tail).blocks).toMatchObject([
        { type: "table" },
        { type: "paragraph", text: expected },
      ]);
    },
  );

  it.each(["block", "code", "bullets"] as const)(
    "keeps compact %s rows independent of inline and quote context",
    (tableMode) => {
      const header = "A|B\n---|---\n";
      const source = header + "foo`bar|1\nlast|a`b\n2|3\nTail";
      const explicit = header + "|foo`bar|1|\n|last|a`b|\n|2|3|\n\nTail";
      const quoted =
        "> A|B|C|D|E\n> ---|---|---|---|---\n> 1|2|3|4|5\n> —||12||—\n> 6|7|8|9|10\n> Tail";
      const framed = quoted
        .replace("—||12||—", "| — | | 12 | | — |")
        .replace("> Tail", ">\n> Tail");
      for (const [raw, separated] of [
        [source, explicit],
        [quoted, framed],
      ] as const) {
        expect(markdownToTelegramRichBlocks(raw, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(separated, { tableMode }),
        );
        expect(markdownToTelegramHtml(raw, { tableMode })).toEqual(
          markdownToTelegramHtml(separated, { tableMode }),
        );
      }
      if (tableMode === "block") {
        expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
          {
            type: "table",
            cells: [
              [{ text: "A" }, { text: "B" }],
              [{ text: "foo`bar" }, { text: "1" }],
              [{ text: "last" }, { text: "a`b" }],
              [{ text: "2" }, { text: "3" }],
            ],
          },
          paragraph("Tail"),
        ]);
        expect(markdownToTelegramRichBlocks(quoted).blocks).toMatchObject([
          {
            type: "blockquote",
            blocks: [
              {
                type: "table",
                cells: [
                  expect.any(Array),
                  expect.any(Array),
                  [{ text: "—" }, {}, { text: "12" }, {}, { text: "—" }],
                  expect.any(Array),
                ],
              },
              paragraph("Tail"),
            ],
          },
        ]);
      }
    },
  );

  it.each(["", "\nTail"])(
    "does not require a later row to keep compact literal backticks before %j",
    (tail) => {
      const source = "A|B\n---|---\n0|0\nfoo`bar|1\nlast|a`b" + tail;
      const framed =
        "A|B\n---|---\n0|0\n| foo`bar | 1 |\n| last | a`b |" + (tail ? "\n" + tail : "");
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "A" }, { text: "B" }],
            [{ text: "0" }, { text: "0" }],
            [{ text: "foo`bar" }, { text: "1" }],
            [{ text: "last" }, { text: "a`b" }],
          ],
        },
        ...(tail ? [paragraph("Tail")] : []),
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(framed, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(framed, { tableMode }),
        );
      }
    },
  );

  it.each(["ordered", "bullet"])(
    "preserves promoted %s items beyond root code indentation",
    (kind) => {
      const marker = (n: number) => (kind === "ordered" ? n + "." : "-");
      const item = (n: number, text: string) => ({
        blocks: [paragraph(text)],
        ...(kind === "ordered" ? { type: "1", value: n } : {}),
      });
      const source = [
        "10. Parent",
        "    " + marker(1) + " First",
        "**Section**",
        "    " + marker(2) + " Second",
        "    " + marker(3) + " Third",
      ].join("\n");
      expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
        {
          type: "list",
          items: [
            {
              value: 10,
              type: "1",
              blocks: [paragraph("Parent"), { type: "list", items: [item(1, "First")] }],
            },
          ],
        },
        paragraph({ type: "bold", text: "Section" }),
        { type: "list", items: [item(2, "Second"), item(3, "Third")] },
      ]);
    },
  );

  it("does not pair literal operators inside different code elements as spoilers", () => {
    const source =
      "- Run <code>a || b</code>\n**Section 2**\nThen run <code>c || d</code>\n- Next item";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      {
        type: "list",
        items: [{ blocks: [paragraph(["Run ", { type: "code", text: "a || b" }])] }],
      },
      paragraph([
        { type: "bold", text: "Section 2" },
        "\nThen run ",
        { type: "code", text: "c || d" },
      ]),
      { type: "list", items: [{ blocks: [paragraph("Next item")] }] },
    ]);
  });

  it("keeps repeated tables and tails inside a single quoted item", () => {
    const source =
      "> 10. Parent\n>\n>     A|B\n>     ---|---\n>     1|2\n>     Tail one\n>\n>     C|D\n>     ---|---\n>     3|4\n>     Tail two";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "blockquote",
        blocks: [
          {
            type: "list",
            items: [
              {
                value: 10,
                blocks: [
                  paragraph("Parent"),
                  {
                    type: "table",
                    cells: [
                      [{ text: "A" }, { text: "B" }],
                      [{ text: "1" }, { text: "2" }],
                    ],
                  },
                  paragraph("Tail one"),
                  {
                    type: "table",
                    cells: [
                      [{ text: "C" }, { text: "D" }],
                      [{ text: "3" }, { text: "4" }],
                    ],
                  },
                  paragraph("Tail two"),
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it.each([
    ["    ", "\t"],
    ["\t", "    "],
  ])("promotes equal-column siblings indented with %j and %j", (second, third) => {
    const source =
      "10. Parent\n    - First\n**Section**\n" + second + "- Second\n" + third + "- Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "list",
        items: [
          {
            value: 10,
            blocks: [
              paragraph("Parent"),
              { type: "list", items: [{ blocks: [paragraph("First")] }] },
            ],
          },
        ],
      },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [{ blocks: [paragraph("Second")] }, { blocks: [paragraph("Third")] }],
      },
    ]);
  });

  it.each(["code", "pre"])("keeps independent rows between literal %s tag cells", (tag) => {
    const rows =
      "Name|Example\n---|---\nOpen|<" + tag + ">\n| West | 2 |\n| East | 3 |\nClose|</" + tag + ">";
    const source = rows + "\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Name" }, { text: "Example" }],
          [{ text: "Open" }, { text: "<" + tag + ">" }],
          [{ text: "West" }, { text: "2" }],
          [{ text: "East" }, { text: "3" }],
          [{ text: "Close" }, { text: "</" + tag + ">" }],
        ],
      },
      paragraph("Tail"),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(rows + "\n\nTail", { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(rows + "\n\nTail", { tableMode }),
      );
    }
  });

  it.each(["", "\n", "  \n\n"])(
    "preserves same-line children after a section followed by %j",
    (gap) => {
      const source = "10. Parent\n    - First\n**Section**\n" + gap + "    - - Second\n    - Third";
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "list",
          items: [
            {
              value: 10,
              blocks: [
                paragraph("Parent"),
                { type: "list", items: [{ blocks: [paragraph("First")] }] },
              ],
            },
          ],
        },
        paragraph({ type: "bold", text: "Section" }),
        {
          type: "list",
          items: [
            { blocks: [{ type: "list", items: [{ blocks: [paragraph("Second")] }] }] },
            { blocks: [paragraph("Third")] },
          ],
        },
      ]);
    },
  );

  it("keeps the full relative tab width of code beneath a promoted bullet", () => {
    const source = "- Parent\n  - First\n**Section**\n  - Second\n\n    \tliteral\n  - Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [
          { blocks: [paragraph("Second"), { type: "pre", text: "literal" }] },
          { blocks: [paragraph("Third")] },
        ],
      },
    ]);
  });

  it("preserves the content column of a promoted tab-padded marker", () => {
    const source = "- Parent\n  - First\n**Section**\n  -\tSecond\n    - Child\n  - Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [
          {
            blocks: [
              paragraph("Second"),
              { type: "list", items: [{ blocks: [paragraph("Child")] }] },
            ],
          },
          { blocks: [paragraph("Third")] },
        ],
      },
    ]);
  });

  it.each(["~~~", "```"])("preserves literal tabs in promoted %s fences", (fence) => {
    const source = [
      "- Parent",
      "  - First",
      "**Section**",
      "  - Second",
      "    " + fence,
      "    \treturn 1",
      "    " + fence,
      "  - Third",
    ].join("\n");
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [
          { blocks: [paragraph("Second"), { type: "pre", text: "\treturn 1" }] },
          { blocks: [paragraph("Third")] },
        ],
      },
    ]);
  });

  it.each([
    ["~~~js\nreturn 1\n~~~", { type: "pre", language: "js", text: "return 1" }],
    ["Body text", { type: "paragraph", text: ["\n", "Body text"] }],
    [
      table,
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
    ],
  ] as const)("retains the block type after a released section: %s", (body, block) => {
    const source = "10. Item\n**Section**\n\n    " + body.replaceAll("\n", "\n    ") + "\n11. Next";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ value: 10, blocks: [paragraph("Item")] }] },
      paragraph({ type: "bold", text: "Section" }),
      block,
      { type: "list", items: [{ value: 11, blocks: [paragraph("Next")] }] },
    ]);
  });

  it("respects a tab before a nested quote marker", () => {
    const source = "> > - First\n> \t> **Section**\n> > - Next";
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
      {
        type: "blockquote",
        blocks: [
          { type: "list", items: [{ blocks: [paragraph("First")] }] },
          paragraph({ type: "bold", text: "Section" }),
          { type: "list", items: [{ blocks: [paragraph("Next")] }] },
        ],
      },
    ]);
  });

  it.each(["bullet", "ordered"])(
    "keeps %s siblings when promoted indentation decreases",
    (kind) => {
      const marker = (n: number) => (kind === "ordered" ? n + "." : "-");
      const item = (n: number, text: string) => ({
        blocks: [paragraph(text)],
        ...(kind === "ordered" ? { type: "1", value: n } : {}),
      });
      const source = [
        "10. Parent",
        "    " + marker(1) + " First",
        "**Section**",
        "     " + marker(2) + " Second",
        "    " + marker(3) + " Third",
      ].join("\n");
      expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
        {
          type: "list",
          items: [
            {
              value: 10,
              type: "1",
              blocks: [paragraph("Parent"), { type: "list", items: [item(1, "First")] }],
            },
          ],
        },
        paragraph({ type: "bold", text: "Section" }),
        { type: "list", items: [item(2, "Second"), item(3, "Third")] },
      ]);
    },
  );

  it("stops removing a deeper parent indent when its original range ends", () => {
    const source =
      "10. Parent\n    - First\n      - Inner\n**Section**\n      - Second\n    - Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [{ blocks: [paragraph("Second")] }, { blocks: [paragraph("Third")] }],
      },
    ]);
  });

  it("preserves every tab-padded marker on a promoted line", () => {
    const source =
      "- Parent\n  - First\n**Section**\n  -\t-\tSecond\n\n            literal\n  - Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [
          {
            blocks: [
              {
                type: "list",
                items: [{ blocks: [paragraph("Second"), { type: "pre", text: "literal" }] }],
              },
            ],
          },
          { blocks: [paragraph("Third")] },
        ],
      },
    ]);
  });

  it.each(["- First", "10. First"])(
    "retains indentation left by a tab after the quote for %s",
    (first) => {
      const source = "> " + first + "\n>\tcontinued\n> Outside";
      const result = markdownToTelegramRichBlocks(source);
      expect(result).toEqual(markdownToTelegramRichBlocks(source.replace(">\t", ">   ")));
      expect(result.blocks).toMatchObject([
        {
          type: "blockquote",
          blocks: [
            { type: "list", items: [{ blocks: [paragraph("First\ncontinued")] }] },
            paragraph("Outside"),
          ],
        },
      ]);
    },
  );

  it("separates the tail of a table exposed by list repair", () => {
    const source = "- Item\n" + table + "\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list", items: [{ blocks: [paragraph("Item")] }] },
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      paragraph("Tail"),
    ]);
  });

  it("preserves framed rows between literal HTML comment tokens", () => {
    const rows =
      "| Token | Meaning |\n|---|---|\n| <!-- | Comment opener |\n| # | Hash |\n| --> | Comment closer |";
    const source = rows + "\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Token" }, { text: "Meaning" }],
          [{ text: "<!--" }, { text: "Comment opener" }],
          [{ text: "#" }, { text: "Hash" }],
          [{ text: "-->" }, { text: "Comment closer" }],
        ],
      },
      paragraph("Tail"),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(rows + "\n\nTail", { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(rows + "\n\nTail", { tableMode }),
      );
    }
  });

  it("treats a zero-width no-break space as text, not list indentation", () => {
    expect(markdownToTelegramRichBlocks("- First\n\uFEFF**Section**\n- Next").blocks).toMatchObject(
      [
        { type: "list", items: [{ blocks: [paragraph("First")] }] },
        paragraph({ type: "bold", text: "Section" }),
        { type: "list", items: [{ blocks: [paragraph("Next")] }] },
      ],
    );
  });

  it("keeps the complete link when both label lines contain pipes", () => {
    const rows = "A|B\n---|---\n1|2";
    const link = "[Build | test\nDeploy | release](\nhttps://example.test)";
    const source = rows + "\n" + link;
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      paragraph({
        type: "url",
        text: "Build | test\nDeploy | release",
        url: "https://example.test",
      }),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const separate = rows + "\n\n" + link;
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(separate, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(separate, { tableMode }),
      );
    }
  });

  it("preserves an interior one-cell row before another framed row but releases trailing prose", () => {
    const rows = "| Item |\n| --- |\n| Apple |\nBanana\n| Cherry |";
    const source = rows + "\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Item" }],
          [{ text: "Apple" }],
          [{ text: "Banana" }],
          [{ text: "Cherry" }],
        ],
      },
      paragraph("Tail"),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = rows.replace("Banana", "| Banana |") + "\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
    expect(
      markdownToTelegramRichBlocks(source + "\n| Other |\n| --- |\n| Plum |").blocks,
    ).toMatchObject([
      { type: "table" },
      paragraph("Tail"),
      { type: "table", cells: [[{ text: "Other" }], [{ text: "Plum" }]] },
    ]);
  });

  it.each(["3|4", "|3|4|"])("keeps %s after an interior short row", (row) => {
    const rows = "A|B\n---|---\n1|2\nOnly first cell\n" + row;
    const source = rows + "\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
          [{ text: "Only first cell" }, {}],
          [{ text: "3" }, { text: "4" }],
        ],
      },
      paragraph("Tail"),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = rows.replace("Only first cell", "| Only first cell | |") + "\n\nTail";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it.each(["| Cherry\n| Date", "Cherry |\nDate |"])(
    "recognizes one-sided rows after a short cell: %s",
    (next) => {
      const source = "| Item |\n| --- |\n| Apple |\nBanana\n" + next + "\nTail";
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: ["Item", "Apple", "Banana", "Cherry", "Date"].map((text) => [{ text }]),
        },
        paragraph("Tail"),
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const explicit = "| Item |\n| --- |\n| Apple |\n| Banana |\n| Cherry |\n| Date |\n\nTail";
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it.each([
    "Result: **||Build\nstatus||**.",
    "Result: ||Build\nstatus||.",
    "Use (`a | b\nc | d`) here.",
    "Use **`a | b\nc | d`** here.",
  ])("releases punctuated multiline formatting intact: %s", (tail) => {
    const source = table + "\n" + tail;
    const explicit = table + "\n\n" + tail;
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}],
          [{}, {}],
        ],
      },
      { type: "paragraph" },
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it.each(["| | |", "| --- |", "| --- | --- | --- |", "| -- | : |"])(
    "does not split a table before a row resembling a delimiter: %s",
    (row) => {
      const rows = "A|B\n---|---\n1|2\nOnly first cell\n3|4\n" + row + "\n5|6";
      const source = rows + "\nTail";
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "A" }, { text: "B" }],
            [{ text: "1" }, { text: "2" }],
            [{ text: "Only first cell" }, {}],
            [{ text: "3" }, { text: "4" }],
            [{}, {}],
            [{ text: "5" }, { text: "6" }],
          ],
        },
        paragraph("Tail"),
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const explicit = rows.replace("Only first cell", "| Only first cell | |") + "\n\nTail";
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it("retains framed rows after a literal HTML opener in the first cell", () => {
    const rows = "Example|Description\n---|---\n<b>|Bold opener\n| West | 2 |\n| East | 3 |";
    const tail = "Close bold with </b>.";
    const source = rows + "\n" + tail;
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Example" }, { text: "Description" }],
          [{ text: "<b>" }, { text: "Bold opener" }],
          [{ text: "West" }, { text: "2" }],
          [{ text: "East" }, { text: "3" }],
        ],
      },
      paragraph(tail),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = rows + "\n\n" + tail;
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("preserves a literal tab after a partially consumed tab in a promoted fence", () => {
    const source =
      "- Parent\n  - First\n**Section**\n  - Second\n      ~~~\n    \t\tvalue\n      ~~~\n  - Third";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [
          { blocks: [paragraph("Second"), { type: "pre", text: "  \tvalue" }] },
          { blocks: [paragraph("Third")] },
        ],
      },
    ]);
  });

  it("keeps compact rows after a literal HTML opener without splitting a real HTML span", () => {
    const rows = "Example|Description\n---|---\n<b>|Bold opener\nWest|2\nEast|3";
    const tail = "Close bold with </b>.";
    const source = rows + "\n" + tail;
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Example" }, { text: "Description" }],
          [{ text: "<b>" }, { text: "Bold opener" }],
          [{ text: "West" }, { text: "2" }],
          [{ text: "East" }, { text: "3" }],
        ],
      },
      paragraph(tail),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      for (const [before, after] of [
        [rows, tail],
        [table, "<b>Build | test\nDeploy | release\nstatus</b>"],
      ] as const) {
        const actual = before + "\n" + after;
        const explicit = before + "\n\n" + after;
        expect(markdownToTelegramRichBlocks(actual, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(actual, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    }
  });

  it.each(["", "\nTail"])(
    "retains compact rows between literal comment delimiters before %j",
    (tail) => {
      const rows = "Token|Meaning\n---|---\n<!--|Comment opener\n| # | Hash\nComment closer|-->";
      const source = rows + tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "Token" }, { text: "Meaning" }],
            [{ text: "<!--" }, { text: "Comment opener" }],
            [{ text: "#" }, { text: "Hash" }],
            [{ text: "Comment closer" }, { text: "-->" }],
          ],
        },
        ...(tail ? [paragraph("Tail")] : []),
      ]);
      const explicit =
        "| Token | Meaning |\n|---|---|\n| <!-- | Comment opener |\n| # | Hash |\n| Comment closer | --> |" +
        (tail ? "\n\nTail" : "");
      for (const tableMode of ["block", "code", "bullets"] as const) {
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it("keeps a multiline spoiler with an interior pipe outside the table", () => {
    const rows = "A|B\n---|---\n1|2";
    const tail = "Result: ||Build | test\nand check the logs||.\nTail";
    const source = rows + "\n" + tail;
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      paragraph([
        "Result: ",
        { type: "spoiler", text: "Build | test\nand check the logs" },
        ".\nTail",
      ]),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = rows + "\n\n" + tail;
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("does not read quoted empty edge cells as a prose spoiler", () => {
    const source = "> A|B|C|D\n> ---|---|---|---\n> ||12|OK|Yes|\n> |23|45|67||\n> Tail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "blockquote",
        blocks: [
          {
            type: "table",
            cells: [
              [{}, {}, {}, {}],
              [{}, { text: "12" }, { text: "OK" }, { text: "Yes" }],
              [{ text: "23" }, { text: "45" }, { text: "67" }, {}],
            ],
          },
          paragraph("Tail"),
        ],
      },
    ]);
  });

  it.each(["| 1 | 2 | 3 |", "1|2|3"])("keeps %s between empty cells on separate rows", (middle) => {
    const source = "A|B|C\n---|---|---\nNorth ||Open\n" + middle + "\nSouth|| West\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}, {}],
          [{ text: "North" }, {}, { text: "Open" }],
          [{ text: "1" }, { text: "2" }, { text: "3" }],
          [{ text: "South" }, {}, { text: "West" }],
        ],
      },
      paragraph("Tail"),
    ]);
  });

  it("keeps the parsed literal body when a pre contains a list-shaped paragraph", () => {
    expect(markdownToTelegramRichBlocks("<pre>\n\n- example\nwrapped\n\n</pre>").blocks).toEqual([
      { type: "pre", text: "\n\n• example\nwrapped\n\n" },
    ]);
  });

  it.each(["", "\nClose with </b>."])(
    "isolates a table header's HTML example from its body before %j",
    (tail) => {
      const rows = "Opening <b> tag | Meaning\n--- | ---\nAlpha | First\nBeta | Second";
      const source = rows + tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "Opening <b> tag" }, { text: "Meaning" }],
            [{ text: "Alpha" }, { text: "First" }],
            [{ text: "Beta" }, { text: "Second" }],
          ],
        },
        ...(tail ? [paragraph("Close with </b>.")] : []),
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const explicit =
          "| Opening <b> tag | Meaning |\n| --- | --- |\n| Alpha | First |\n| Beta | Second |" +
          (tail ? "\n" + tail : "");
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it.each(["Result: ||hidden||", "Use `a|b`"])("recognizes a second header after %s", (between) => {
    const source = [table, between, table, "Tail"].join("\n");
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}],
          [{}, {}],
        ],
      },
      { type: "paragraph" },
      {
        type: "table",
        cells: [
          [{}, {}],
          [{}, {}],
        ],
      },
      paragraph("Tail"),
    ]);
  });

  it("does not promote a non-interrupting ordered marker into a table owner", () => {
    const source = "Intro\n10. A|B\n    ---|---\n    1|2\n    Tail";
    const text = "Intro\n10. A|B\n---|---\n1|2\nTail";
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode }).blocks).toEqual([paragraph(text)]);
      expect(markdownToTelegramHtml(source, { tableMode })).toBe(text);
    }
  });

  it("keeps an existing ordered-list table after releasing the previous table's tail", () => {
    const source = "A|B\n---|---\n1|2\nFirst\n10. A|B\n    ---|---\n    1|2\n    Tail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}],
          [{}, {}],
        ],
      },
      paragraph("First"),
      {
        type: "list",
        items: [
          {
            value: 10,
            blocks: [
              {
                type: "table",
                cells: [
                  [{}, {}],
                  [{}, {}],
                ],
              },
              paragraph("Tail"),
            ],
          },
        ],
      },
    ]);
  });

  it("preserves a one-separator row between empty cells on separate lines", () => {
    const source = "A|B|C\n---|---|---\n0|0|0\nNorth ||Open\n1|2\nSouth|| West\nTail";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{}, {}, {}],
          [{ text: "0" }, { text: "0" }, { text: "0" }],
          [{ text: "North" }, {}, { text: "Open" }],
          [{ text: "1" }, { text: "2" }, {}],
          [{ text: "South" }, {}, { text: "West" }],
        ],
      },
      paragraph("Tail"),
    ]);
    const explicit =
      "A|B|C\n---|---|---\n0|0|0\n| North | | Open |\n| 1 | 2 | |\n| South | | West |\n\nTail";
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it.each([false, true])("preserves list-marker padding around a table (tail: %s)", (tail) => {
    const source = "-    A|B\n      ---|---\n      1|2" + (tail ? "\n      Tail" : "");
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "list",
        items: [
          {
            blocks: [
              {
                type: "table",
                cells: [
                  [{ text: "A" }, { text: "B" }],
                  [{ text: "1" }, { text: "2" }],
                ],
              },
              ...(tail ? [paragraph("Tail")] : []),
            ],
          },
        ],
      },
    ]);
    const explicit =
      "-    | A | B |\n      | --- | --- |\n      | 1 | 2 |" + (tail ? "\n\n      Tail" : "");
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it.each([
    [
      "**1.** First\nSee [how to run\n`cat logs | sort | uniq`\nin production](https://example.test).",
      [
        " First\nSee ",
        {
          type: "url",
          url: "https://example.test",
          text: [
            "how to run\n",
            { type: "code", text: "cat logs | sort | uniq" },
            "\nin production",
          ],
        },
        ".",
      ],
    ],
    [
      "**1.** First\nRead [A ||B](https://example.test)\nC|| for details.",
      [
        " First\nRead ",
        { type: "url", url: "https://example.test", text: ["A ", { type: "spoiler", text: "B" }] },
        { type: "spoiler", text: "\nC" },
        " for details.",
      ],
    ],
  ] satisfies [string, RichText[]][])(
    "keeps nested link formatting in table prose: %s",
    (tail, expected) => {
      const rows = "A|B\n---|---\n1|2";
      const source = rows + "\n" + tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "A" }, { text: "B" }],
            [{ text: "1" }, { text: "2" }],
          ],
        },
        paragraph([{ type: "bold", text: "1." }, ...expected]),
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const explicit = rows + "\n\n" + tail;
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it("keeps a balanced HTML span in one loose item across paragraphs", () => {
    expect(
      markdownToTelegramRichBlocks("- <b>first\n\n  second\nthird</b>\n- Next").blocks,
    ).toEqual([
      {
        type: "list",
        items: [
          { blocks: [paragraph("<b>first"), paragraph(["\n", "second\nthird</b>"])] },
          { blocks: [paragraph("Next")] },
        ],
      },
    ]);
  });

  it("stops a literal code tag in a cell from owning the next paragraph", () => {
    const source = "A|B\n---|---\n| <code> | Example |\nUse <b>A | B</b>.";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "<code>" }, { text: "Example" }],
        ],
      },
      paragraph(["Use ", { type: "bold", text: "A | B" }, "."]),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = "A|B\n---|---\n| <code> | Example |\n\nUse <b>A | B</b>.";
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("preserves an ordered list after the table tail", () => {
    const source = "A|B\n---|---\n1|2\nTail\n10. First\n11. Second\n    continued";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      paragraph("Tail"),
      {
        type: "list",
        items: [
          { value: 10, blocks: [paragraph("First")] },
          { value: 11, blocks: [paragraph("Second\ncontinued")] },
        ],
      },
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = source.replace("\nTail\n", "\n\nTail\n\n");
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("ignores nested code pipes on both opening and interior link lines", () => {
    const source =
      "A|B\n---|---\n1|2\n**1.** First\nSee [compare `a | b`\nwith `a | b | c`\nin production](https://example.test).";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      paragraph([
        { type: "bold", text: "1." },
        " First\nSee ",
        {
          type: "url",
          url: "https://example.test",
          text: [
            "compare ",
            { type: "code", text: "a | b" },
            "\nwith ",
            { type: "code", text: "a | b | c" },
            "\nin production",
          ],
        },
        ".",
      ]),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = source.replace("\n**1.", "\n\n**1.");
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("does not let a literal table example span an unrelated list", () => {
    const source =
      "Token|Meaning\n---|---\nOpen|<b>\n\n- First\n**Section**\n- Second\n\nClose with </b>.";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "Token" }, { text: "Meaning" }],
          [{ text: "Open" }, { text: "<b>" }],
        ],
      },
      { type: "list", items: [{ blocks: [paragraph("First")] }] },
      paragraph({ type: "bold", text: "Section" }),
      { type: "list", items: [{ blocks: [paragraph("Second")] }] },
      paragraph("Close with </b>."),
    ]);
  });

  it.each([
    ["code", "Use <b>A | B</b>.", "bold", "A | B"],
    ["pre", "Result: ||hidden||", "spoiler", "hidden"],
  ] as const)("bounds a last-cell <%s> example", (name, line, type, text) => {
    const tail = "**1.** First\n" + line;
    const tag = "<" + name + ">";
    for (const row of ["Open|" + tag, "| Open | " + tag + " |"]) {
      const rows = "Token|Meaning\n---|---\n" + row;
      const source = rows + "\n" + tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "Token" }, { text: "Meaning" }],
            [{ text: "Open" }, { text: tag }],
          ],
        },
        {
          type: "paragraph",
          text: expect.arrayContaining([
            { type: "bold", text: "1." },
            { type, text },
          ]),
        },
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        const explicit = rows + "\n\n" + tail;
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    }
  });

  it("keeps a complete table between backticks at opposite row edges", () => {
    const source = "A|B\n---|---\n1|2\n`open|2|\n|3|4|\n|5|close`";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
          [{ text: "`open" }, { text: "2" }],
          [{ text: "3" }, { text: "4" }],
          [{ text: "5" }, { text: "close`" }],
        ],
      },
    ]);
    const framed = "A|B\n---|---\n1|2\n| `open | 2 |\n| 3 | 4 |\n| 5 | close` |";
    for (const tableMode of ["block", "code", "bullets"] as const) {
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(framed, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(framed, { tableMode }),
      );
    }
  });

  it("keeps separate quoted HTML examples from owning an intervening list", () => {
    expect(
      markdownToTelegramRichBlocks(
        "> Open bold with <b>.\n\n- First\n**Section**\n- Next\n\n> Close bold with </b>.",
      ).blocks,
    ).toEqual([
      { type: "blockquote", blocks: [paragraph("Open bold with <b>.")] },
      { type: "list", items: [{ blocks: [paragraph("First")] }] },
      paragraph({ type: "bold", text: "Section" }),
      { type: "list", items: [{ blocks: [paragraph("Next")] }] },
      { type: "blockquote", blocks: [paragraph("Close bold with </b>.")] },
    ]);
  });

  it("keeps multiline HTML quotes inside their list item and prose outside", () => {
    expect(
      markdownToTelegramRichBlocks("- <blockquote>First\nSecond</blockquote>\nOutside").blocks,
    ).toEqual([
      {
        type: "list",
        items: [{ blocks: [{ type: "blockquote", blocks: [paragraph("First\nSecond")] }] }],
      },
      paragraph("Outside"),
    ]);
  });

  it("does not carry HTML from an introductory paragraph through a table", () => {
    const source =
      "For bold, open with <b>.\nName|Count\n---|---\nApples|3\nPears|4\nClose with </b>.";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      paragraph("For bold, open with <b>."),
      {
        type: "table",
        cells: [
          [{ text: "Name" }, { text: "Count" }],
          [{ text: "Apples" }, { text: "3" }],
          [{ text: "Pears" }, { text: "4" }],
        ],
      },
      paragraph("Close with </b>."),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = source.replace("\nClose", "\n\nClose");
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it("ignores a pipe in code before a multiline HTML span after a table", () => {
    const source = "A|B\n---|---\n1|2\nUse `x | y`, then <b>A | B\nC</b>.";
    expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
      {
        type: "table",
        cells: [
          [{ text: "A" }, { text: "B" }],
          [{ text: "1" }, { text: "2" }],
        ],
      },
      paragraph([
        "Use ",
        { type: "code", text: "x | y" },
        ", then ",
        { type: "bold", text: "A | B\nC" },
        ".",
      ]),
    ]);
    for (const tableMode of ["block", "code", "bullets"] as const) {
      const explicit = source.replace("\nUse", "\n\nUse");
      expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
        markdownToTelegramRichBlocks(explicit, { tableMode }),
      );
      expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
        markdownToTelegramHtml(explicit, { tableMode }),
      );
    }
  });

  it.each(["\n", "\n\n"])(
    "keeps an ordered item's quote intact after a table with gap %j",
    (gap) => {
      const source =
        "A|B\n---|---\n1|2" + gap + "10. <blockquote>First\nSecond</blockquote>\n11. Next";
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "A" }, { text: "B" }],
            [{ text: "1" }, { text: "2" }],
          ],
        },
        {
          type: "list",
          items: [
            { value: 10, blocks: [{ type: "blockquote", blocks: [paragraph("First\nSecond")] }] },
            { value: 11, blocks: [paragraph("Next")] },
          ],
        },
      ]);
    },
  );

  it.each([true, false])(
    "keeps root and quoted HTML examples apart (quote first: %s)",
    (quotedFirst) => {
      const intro = "Open bold with <b>.";
      const tail = "Close bold with </b>.";
      const source =
        (quotedFirst ? "> " : "") +
        intro +
        "\n\n- First\n**Section 2**\n- Next\n\n" +
        (quotedFirst ? "" : "> ") +
        tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toEqual([
        quotedFirst ? { type: "blockquote", blocks: [paragraph(intro)] } : paragraph(intro),
        { type: "list", items: [{ blocks: [paragraph("First")] }] },
        paragraph({ type: "bold", text: "Section 2" }),
        { type: "list", items: [{ blocks: [paragraph("Next")] }] },
        quotedFirst ? paragraph(tail) : { type: "blockquote", blocks: [paragraph(tail)] },
      ]);
    },
  );

  it("keeps indented code after two tabs on a promoted list marker", () => {
    expect(
      markdownToTelegramRichBlocks("- Parent\n  - First\n**Section**\n  -\t\tSecond\n  - Third")
        .blocks,
    ).toMatchObject([
      { type: "list" },
      paragraph({ type: "bold", text: "Section" }),
      {
        type: "list",
        items: [{ blocks: [{ type: "pre", text: "Second" }] }, { blocks: [paragraph("Third")] }],
      },
    ]);
  });

  it("retains legacy list spacing with CR-only lines", () => {
    expect(markdownToTelegramHtml("- Bullet\r2. Next")).toBe("• Bullet\n\n2. Next");
    expect(markdownToTelegramHtml("• Bullet\r2. Next")).toBe("• Bullet\n2. Next");
  });

  it.each(["", "\nTail"])(
    "keeps a compact empty cell after a leading-pipe row before %j",
    (tail) => {
      const source = "A|B|C\n---|---|---\n| North ||Open\nSouth|| West" + tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "A" }, { text: "B" }, { text: "C" }],
            [{ text: "North" }, {}, { text: "Open" }],
            [{ text: "South" }, {}, { text: "West" }],
          ],
        },
        ...(tail ? [paragraph("Tail")] : []),
      ]);
      const explicit =
        "A|B|C\n---|---|---\n| North | | Open |\n| South | | West |" + (tail ? "\n\nTail" : "");
      for (const tableMode of ["block", "code", "bullets"] as const) {
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

  it.each([
    ["<pre>\n\n> prompt\n\n- example\nwrapped\n\n</pre>", "\n\nprompt\n\n• example\nwrapped\n\n"],
    ["<pre>\n\n- example\nwrapped\n\n> quoted\n\n</pre>", "\n\n• example\nwrapped\n\nquoted\n\n"],
    ["<pre>\n\n> - example\n> wrapped\n\n</pre>", "\n\n• example\nwrapped\n\n"],
  ] as const)("preserves preformatted list spacing across quote boundaries: %s", (source, text) => {
    expect(markdownToTelegramRichBlocks(source).blocks).toEqual([{ type: "pre", text }]);
  });

  it.each([
    ["- ", "**Section**\n- Next"],
    ["10. ", "• Note"],
  ] as const)(
    "keeps an indented table tail in its %sitem but releases the next section",
    (marker, after) => {
      const indent = " ".repeat(marker.length);
      const rows = marker + "Parent\n\n" + indent + ["A|B", "---|---", "1|2"].join("\n" + indent);
      const source = rows + "\n" + indent + "Tail\n" + after;
      const explicit = rows + "\n\n" + indent + "Tail\n\n" + after;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "list",
          items: [
            {
              ...(marker === "10. " ? { value: 10 } : {}),
              blocks: [
                paragraph("Parent"),
                {
                  type: "table",
                  cells: [
                    [{ text: "A" }, { text: "B" }],
                    [{ text: "1" }, { text: "2" }],
                  ],
                },
                paragraph("Tail"),
              ],
            },
          ],
        },
        ...(marker === "10. "
          ? [paragraph("• Note")]
          : [
              paragraph({ type: "bold", text: "Section" }),
              { type: "list", items: [{ blocks: [paragraph("Next")] }] },
            ]),
      ]);
      for (const tableMode of ["block", "code", "bullets"] as const) {
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
      }
    },
  );

  it.each([
    [
      "**1.** First\nUse <b>x | y</b>, then `a | b\nc` here.",
      [
        { type: "bold", text: "1." },
        " First\nUse ",
        { type: "bold", text: "x | y" },
        ", then ",
        { type: "code", text: "a | b c" },
        " here.",
      ],
    ],
    [
      "Use <b>x | y</b>, then <code>a | b</code>.",
      ["Use ", { type: "bold", text: "x | y" }, ", then ", { type: "code", text: "a | b" }, "."],
    ],
    [
      "**1.** First\nResult: ||Build\ncompare A | B before publishing\nand check the logs||.",
      [
        { type: "bold", text: "1." },
        " First\nResult: ",
        { type: "spoiler", text: "Build\ncompare A | B before publishing\nand check the logs" },
        ".",
      ],
    ],
  ] satisfies [string, RichText[]][])(
    "keeps mixed formatting together after the final table row: %s",
    (tail, expected) => {
      const source = table + "\n" + tail;
      expect(markdownToTelegramRichBlocks(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{ text: "A" }, { text: "B" }],
            [{ text: "1" }, { text: "2" }],
          ],
        },
        paragraph(expected),
      ]);
      const explicit = table + "\n\n" + tail;
      for (const tableMode of ["block", "code", "bullets"] as const) {
        expect(markdownToTelegramRichBlocks(source, { tableMode })).toEqual(
          markdownToTelegramRichBlocks(explicit, { tableMode }),
        );
        expect(markdownToTelegramHtml(source, { tableMode })).toEqual(
          markdownToTelegramHtml(explicit, { tableMode }),
        );
      }
    },
  );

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

  it("splits table rows and album media without duplicating captions", () => {
    const table: InputRichBlock = {
      type: "table",
      caption: "Table caption",
      cells: Array.from({ length: 6 }, (_, index) => [makeCell(`row ${index}`)]),
    };
    const collage: InputRichBlock = {
      type: "collage",
      caption: { text: "Album caption" },
      blocks: Array.from({ length: 51 }, (_, index) => ({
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
    expectBudget(mediaChunks, "media", 50);
    expect(albums.flatMap((album) => album.blocks)).toEqual(collage.blocks);
    expect(albums.flatMap(({ caption }) => (caption ? [caption.text] : []))).toEqual([
      "Album caption",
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
