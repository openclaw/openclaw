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
  const p = paragraph;
  const rich = markdownToTelegramRichBlocks;
  const legacy = markdownToTelegramHtml;
  const modes = ["block", "code", "bullets"] as const;
  const list = (...items: unknown[]) => ({ type: "list", items });
  const itemBlocks = (...blocks: unknown[]) => ({ blocks });
  const bullet = (text: string) => itemBlocks(p(text));
  const ordered = (value: number, ...blocks: unknown[]) => ({ value, blocks });
  const step = (value: number, text: string) => ordered(value, p(text));
  const numberedItem = (value: number, ...blocks: unknown[]) => ({ type: "1", value, blocks });
  const quote = (...blocks: unknown[]) => ({ type: "blockquote", blocks });
  const bold = (text: string): RichText => ({ type: "bold", text });
  const code = (text: string): RichText => ({ type: "code", text });
  const spoiler = (text: string): RichText => ({ type: "spoiler", text });
  const pre = (text: string) => ({ type: "pre", text });
  const url = (text: RichText): RichText => ({ type: "url", url: "https://example.test", text });
  const section = p(bold("Section"));
  const grid = (...rows: (RichText | null)[][]) => ({
    type: "table",
    cells: rows.map((row) => row.map((text) => (text === null ? {} : { text }))),
  });
  const rowsOf = (...rows: string[]) =>
    grid(...rows.map((row) => row.split("|").map((cell) => cell || null)));
  const sampleTable = rowsOf("A|B", "1|2");
  function compareMode(source: string, explicit: string, tableMode: (typeof modes)[number]) {
    expect(rich(source, { tableMode })).toEqual(rich(explicit, { tableMode }));
    expect(legacy(source, { tableMode })).toEqual(legacy(explicit, { tableMode }));
  }
  function compareModes(source: string, explicit: string) {
    for (const mode of modes) {
      compareMode(source, explicit, mode);
    }
  }

  function checkTable(source: string, explicit: string, ...expected: unknown[]) {
    expect(rich(source).blocks).toMatchObject(expected);
    compareModes(source, explicit);
  }
  it.each([
    [
      "-\t| A | B |\n    | - | - |\n    | 1 | 2 |\n    Tail",
      list(itemBlocks(sampleTable, p("Tail"))),
    ],
    [">\t| A | B |\n>\t| - | - |\n>\t| 1 | 2 |\n>\tTail", quote(sampleTable, p("Tail"))],
    [">| A | B |\n>| - | - |\n>| 1 | 2 |\n>Tail", quote(sampleTable, p("Tail"))],
  ] as const)("keeps table coordinates inside compact containers: %s", (source, expected) => {
    expect(rich(source).blocks).toMatchObject([expected]);
  });
  it.each(["", "<br>\n"])("separates adjacent tables with intervening %j", (gap) => {
    const second = "| C | D |\n| - | - |\n| 3 | 4 |";
    const source = table + "\n" + gap + second;
    expect(rich(source).blocks).toMatchObject([
      sampleTable,
      ...(gap ? [p("\n")] : []),
      rowsOf("C|D", "3|4"),
    ]);
    compareModes(source, table + "\n\n" + gap + second);
  });
  it("retains a quoted table after an outdented list paragraph", () => {
    expect(
      rich("> 10. List item\n> lazy break\n>\n>     | A | B |\n>     | - | - |\n>     | 1 | 2 |")
        .blocks,
    ).toMatchObject([quote(list(step(10, "List item")), p("lazy break"), sampleTable)]);
  });
  it("does not count a code span newline as a soft break", () => {
    expect(rich("- item `multi\nline`\n~~strike 1\nstrike 2~~").blocks).toEqual([
      list(itemBlocks(p(["item ", code("multi line")]))),
      p({ type: "strikethrough", text: "strike 1\nstrike 2" }),
    ]);
  });
  it("uses the loose paragraph's owning indent for inline styles", () => {
    expect(rich("10. Item\n\n    ~~strike 1\nstrike 2~~\nOutside").blocks).toMatchObject([
      list(
        ordered(10, p("Item"), p(["\n", { type: "strikethrough", text: "strike 1\nstrike 2" }])),
      ),
      p("Outside"),
    ]);
  });
  it.each([
    ["<b>a | b</b>", bold("a | b"), ["<b>a", "b</b>"]],
    ["||a | b||", spoiler("a | b"), ["", "a"]],
  ] as const)(
    "treats a balanced %s as formatted prose, not an unframed row",
    (tail, formatted, cells) => {
      const columns = "Col 1 | Col 2\n--- | ---";
      const source = columns + "\n" + tail;
      checkTable(source, columns + "\n\n" + tail, rowsOf("Col 1|Col 2"), p(formatted));
      expect(markdownToIRWithMeta(source, { tableMode: "block" }).tables[0]?.rows).toEqual([cells]);
    },
  );
  it.each(["Run `cmd1 |\ncmd2` (A | B)", "Answer: ||line 1\nline 2|| and ||more||"])(
    "releases the entire formatted tail even with a later pipe: %s",
    (tail) => {
      checkTable(table + "\n" + tail, table + "\n\n" + tail, sampleTable, ...rich(tail).blocks);
    },
  );
  it.each([1, 2])("retains ordinal two after a table-only split with marker %i", (marker) => {
    expect(
      rich("1. First\n\n   A|B\n   ---|---\n   1|2\n   Tail\n" + marker + ". Second").blocks,
    ).toMatchObject([list(ordered(1, p("First"), sampleTable, p("Tail")), step(2, "Second"))]);
  });
  it("does not let a separated table change paragraph interruption", () => {
    expect(rich(table + "\n\nSome text:\n2. Item").blocks).toMatchObject([
      sampleTable,
      p("Some text:\n2. Item"),
    ]);
  });
  it("retains an explicit ordered start after a table tail", () => {
    expect(rich("| A | B |\n| - | - |\n| 1 | 2 |\nTail\n2. Second").blocks).toMatchObject([
      sampleTable,
      p("Tail"),
      list(step(2, "Second")),
    ]);
  });

  it("keeps inline code pipes inside a multiline spoiler after a table", () => {
    const head = "A | B\n--- | ---";
    const tail = "see ||alpha `a || b`\nbeta|| now";
    const source = head + "\n" + tail;
    checkTable(
      source,
      head + "\n\n" + tail,
      rowsOf("A|B"),
      p(["see ", { type: "spoiler", text: ["alpha ", code("a || b"), "\nbeta"] }, " now"]),
    );
    expect(legacy(source, { tableMode: "block" })).toBe(
      legacy(head, { tableMode: "block" }) +
        "\nsee <tg-spoiler>alpha <code>a || b</code>\nbeta</tg-spoiler> now",
    );
  });
  it.each([
    [
      "see ||alpha\nbeta|| now",
      ["see ", spoiler("alpha\nbeta"), " now"],
      "see <tg-spoiler>alpha\nbeta</tg-spoiler> now",
    ],
    ["`a|b\n|c|d|\ne`", code("a|b |c|d| e"), "<code>a|b |c|d| e</code>"],
    ["<code>|a\nb|</code>", code("|a\nb|"), "<code>|a\nb|</code>"],
  ] satisfies [string, RichText, string][])(
    "protects every pipe in the multiline span %s",
    (tail, expected, html) => {
      const head = "| A | B |\n| --- | --- |";
      const source = head + "\n" + tail;
      checkTable(source, head + "\n\n" + tail, rowsOf("A|B"), p(expected));
      expect(legacy(source, { tableMode: "block" })).toBe(
        legacy(head, { tableMode: "block" }) + "\n" + html,
      );
    },
  );
  it.each([
    [
      "A|B|C|D\n---|---|---|---",
      "||12|OK|Yes|\n|23|45|67||\nTail",
      [spoiler("12|OK|Yes|\n|23|45|67"), "\nTail"],
    ],
    [
      "Token|Meaning\n---|---\n+|plus",
      "`|backtick\nUse `code` here.",
      [code("|backtick Use "), "code` here."],
    ],
    [
      "A|B|C\n---|---|---",
      "North ||Open\nSouth|| West\n| 1 | 2 | 3 |\nTail",
      ["North ", spoiler("Open\nSouth"), " West\n| 1 | 2 | 3 |\nTail"],
    ],
    [
      "Token|Meaning\n---|---\n+|plus",
      "`|backtick\nx|letter\n`|backtick\nTail",
      [code("|backtick x|letter "), "|backtick\nTail"],
    ],
    [
      "A|B\n---|---",
      "`|backtick\nUse ` as a literal character.",
      [code("|backtick Use "), " as a literal character."],
    ],
    [
      "A|B\n---|---\nnormal|0",
      "foo`bar|1\nmiddle|2\nlast|a`b\nTail",
      ["foo", code("bar|1 middle|2 last|a"), "b\nTail"],
    ],
    [
      "A|B\n---|---",
      "foo`bar|1\nlast|a`b\n2|3\nTail",
      ["foo", code("bar|1 last|a"), "b\n2|3\nTail"],
    ],
    ["A|B\n---|---\n1|2", "`open|2|\n|3|4|\n|5|close`", code("open|2| |3|4| |5|close")],
  ] satisfies [string, string, RichText][])(
    "prefers a balanced span over unframed cells after %s: %s",
    (rows, tail, expected) => {
      const source = rows + "\n" + tail;
      checkTable(source, rows + "\n\n" + tail, ...rich(rows).blocks, p(expected));
    },
  );
  const bareHeader = "| A | B |\n|---|---|";
  it.each([
    "See ||secret\ncontinued||",
    "`x|\ny`",
    "Use `x|\ny`",
    "an`x|y\nz`",
    "<b><b>sub</b>x|y</b>",
    '<b title="x|y">z</b>',
    '<b title="x|y">z',
    "<B>x|y</B>",
    "`|abc\nz`",
    "<b>|abc\nz</b>",
    "||foo |\nbar||",
    "||secret|| and ||more||",
    "||a\nb||\n| x | y |",
  ])("skips the whole leading span: %s", (tail) => {
    checkTable(
      bareHeader + "\n" + tail,
      bareHeader + "\n\n" + tail,
      rowsOf("A|B"),
      ...rich(tail).blocks,
    );
  });
  it.each(["<b>one|two</b> | three", "||one|two|| | three", "`x|y` | other"])(
    "retains a real separator after a closed span: %s",
    (row) => {
      const source = bareHeader + "\n" + row;
      expect(rich(source).blocks).toMatchObject([
        {
          type: "table",
          cells: [
            [{}, {}],
            [{}, {}],
          ],
        },
      ]);
      expect(legacy(source, { tableMode: "code" })).toMatch(/<\/code><\/pre>$/u);
    },
  );
  it.each([
    [bareHeader, "outside\n| x | y |", "outside\n| x | y |", "outside\n| x | y |"],
    [
      table,
      "||secret||\n| x | y |",
      [spoiler("secret"), "\n| x | y |"],
      "<tg-spoiler>secret</tg-spoiler>\n| x | y |",
    ],
    [
      bareHeader,
      "||secret\ncontinued||",
      spoiler("secret\ncontinued"),
      "<tg-spoiler>secret\ncontinued</tg-spoiler>",
    ],
    [bareHeader, "`x|y\nz`", code("x|y z"), "<code>x|y z</code>"],
    [bareHeader, "<b>x|y</b>", bold("x|y"), "<b>x|y</b>"],
    [bareHeader, "<b>x|y\nz</b>", bold("x|y\nz"), "<b>x|y\nz</b>"],
  ] satisfies [string, string, RichText, string][])(
    "ends %s at the first non-row: %s",
    (rows, tail, expected, html) => {
      const source = rows + "\n" + tail;
      checkTable(
        source,
        rows + "\n\n" + tail,
        rows === table ? sampleTable : rowsOf("A|B"),
        p(expected),
      );
      expect(legacy(source, { tableMode: "block" })).toBe(
        legacy(rows, { tableMode: "block" }) + "\n" + html,
      );
    },
  );
  it.each([
    [
      "- > - inner\n  > outside",
      [list(itemBlocks(quote(list(bullet("inner")), p("outside"))))],
      "• <blockquote>\n  • inner\noutside</blockquote>",
    ],
    [
      "- first\noutside\n  ===",
      [list(itemBlocks({ type: "heading", size: 1, text: "first\noutside" }))],
      "• first\noutside",
    ],
    [
      "3. first\noutside\n1. restarted",
      [list(numberedItem(3, p("first"))), p("outside"), list(numberedItem(1, p("restarted")))],
      "3. first\noutside\n4. restarted",
    ],
    [
      "3) first\noutside\n7) restarted",
      [list(numberedItem(3, p("first"))), p("outside"), list(numberedItem(7, p("restarted")))],
      "3. first\noutside\n4. restarted",
    ],
    ["- first  \noutside", [list(bullet("first\noutside"))], "• first\noutside"],
    ["- first\\\noutside", [list(bullet("first\noutside"))], "• first\noutside"],
    [
      "- first\n\n  second\noutside\n- third",
      [list(itemBlocks(p("first"), p(["\n", "second"]))), p("outside"), list(bullet("third"))],
      "• first\n\nsecond\noutside\n\n• third",
    ],
  ] satisfies [string, unknown[], string][])(
    "preserves list ownership in rich and legacy output: %s",
    (source, blocks, html) => {
      expect(rich(source).blocks).toEqual(blocks);
      expect(legacy(source)).toBe(html);
    },
  );
  it("does not leak a previous outdent to the next render", () => {
    for (const render of [rich, legacy]) {
      render("- first\noutside");
    }
    expect(rich("- next\n  inside").blocks).toEqual([list(bullet("next\ninside"))]);
    expect(legacy("- next\n  inside")).toBe("• next\ninside");
  });
  describe.each(modes)("%s tables", (tableMode) => {
    it.each(
      Object.entries({
        "ends tables in rich and legacy output": [table + "\nTail", table + "\n\nTail"],
        "preserves empty cells in compact rows": [
          "A|B|C|D|E\n---|---|---|---|---\nNorth||12||OK\nTail",
          "A|B|C|D|E\n---|---|---|---|---\n| North | | 12 | | OK |\n\nTail",
        ],
        "keeps spaced empty cells but releases a styled spoiler": [
          "A|B|C|D|E\n---|---|---|---|---\nNorth || 12 || OK\nResult: **||hidden||**",
          "A|B|C|D|E\n---|---|---|---|---\n| North | | 12 | | OK |\n\nResult: **||hidden||**",
        ],
        "distinguishes formatted cells from a prose spoiler": [
          "A|B|C|D|E\n---|---|---|---|---\n**North**||12||OK\n**South** || 13 || **Ready**\nResult: ||hidden|| today.",
          "A|B|C|D|E\n---|---|---|---|---\n| **North** | | 12 | | OK |\n| **South** | | 13 | | **Ready** |\n\nResult: ||hidden|| today.",
        ],
        "keeps a completely empty row in tables": [
          "|A|B|C|\n|---|---|---|\n||||\nTail",
          "|A|B|C|\n|---|---|---|\n| | | |\n\nTail",
        ],
        "keeps empty edge cells in tables": [
          "A|B|C|D\n---|---|---|---\nNorth || 12 ||\n|| 34 || South\nTail",
          "A|B|C|D\n---|---|---|---\n| North | | 12 | |\n| | 34 | | South |\n\nTail",
        ],
        "preserves formatting on both sides of empty cells": [
          "A|B|C|D|E\n---|---|---|---|---\n**North**||12||**OK**\nTail",
          "A|B|C|D|E\n---|---|---|---|---\n| **North** | | 12 | | **OK** |\n\nTail",
        ],
        "keeps a short row before a full-width row": [
          "A|B|C|D|E|F\n---|---|---|---|---|---\nNorth||12||OK\n1|2|3|4|5|6\nTail",
          "A|B|C|D|E|F\n---|---|---|---|---|---\n| North | | 12 | | OK | |\n1|2|3|4|5|6\n\nTail",
        ],
        "releases multiline spoiler text from tables": [
          table + "\nResult: ||Build\nstatus||",
          table + "\n\nResult: ||Build\nstatus||",
        ],
        "does not pair empty cells across rows": [
          "A|B|C|D\n---|---|---|---\n| |12|OK|Yes|\n|23|45|67| |\nTail",
          "A|B|C|D\n---|---|---|---\n| |12|OK|Yes|\n|23|45|67| |\n\nTail",
        ],
        "keeps tables starting at a list marker inside that item": [
          "- " + table.replaceAll("\n", "\n  ") + "\n  Tail",
          "- " + table.replaceAll("\n", "\n  ") + "\n\n  Tail",
        ],
        "treats glob stars in different rows as literals": [
          "Pattern|Action\n---|---\n*foo|include\nbar*|exclude\nTail",
          "Pattern|Action\n---|---\n| *foo | include |\n| bar* | exclude |\n\nTail",
        ],
        "preserves glob cells and a following multiline link": [
          "Source|Destination\n---|---\n*.jpg | archive/*\n[Open | report](\nhttps://example.test)",
          "Source|Destination\n---|---\n| *.jpg | archive/* |\n\n[Open | report](\nhttps://example.test)",
        ],
        "preserves an unmatched double pipe between styled cells": [
          "A|B|C\n---|---|---\n**West||Open**\nNorth|42|Ready\nTail",
          "A|B|C\n---|---|---\n| **West | | Open** |\nNorth|42|Ready\n\nTail",
        ],
        "keeps a literal backtick cell before table prose with code": [
          "Token|Meaning\n---|---\n+|plus\n| ` | backtick |\nUse `code` here.",
          "Token|Meaning\n---|---\n+|plus\n| ` | backtick |\n\nUse `code` here.",
        ],
        "recognizes a delimiter only after a table header": [
          table + "\n:--:\nPlain tail.",
          table + "\n\n:--:\nPlain tail.",
        ],
        "retains linked cells flanking empty cells": [
          "A|B|C|D|E\n---|---|---|---|---\n[West](https://example.test)||12||[OK](https://example.test)\nTail",
          "A|B|C|D|E\n---|---|---|---|---\n| [West](https://example.test) | | 12 | | [OK](https://example.test) |\n\nTail",
        ],
        "protects each pipe in multiline code after a table": [
          table + "\nUse `a | b\nc | d` here.",
          table + "\n\nUse `a | b\nc | d` here.",
        ],
        "keeps two complete rows with one empty cell each": [
          "A|B|C\n---|---|---\n|North ||Open|\n|South|| West|\n| 1 | 2 | 3 |\nTail",
          "A|B|C\n---|---|---\n| North | | Open |\n| South | | West |\n| 1 | 2 | 3 |\n\nTail",
        ],
        "releases an entire multiline HTML span from tables": [
          table + "\n<b>A | B\nC</b>",
          table + "\n\n<b>A | B\nC</b>",
        ],
      } satisfies Record<string, [string, string]>),
    )("%s", (_name, [source, explicit]) => compareMode(source, explicit, tableMode));
  });
  it.each(
    Object.entries({
      "keeps pipe-bearing rows and releases only the pipe-less tail": [
        table + "\n3\\|4 | 5\n6 | 7\nPlain tail.",
        [grid([null, null], ["1", "2"], ["3|4", "5"], ["6", "7"]), p("Plain tail.")],
      ],
      "keeps indented content, adjacent lists and non-interrupting numbers distinct": [
        "Some text:\n2. Item\nStill prose\n- First\n  continuation\n- Second\n2. Next",
        [
          p("Some text:\n2. Item\nStill prose"),
          list(bullet("First\ncontinuation"), bullet("Second")),
          list(step(2, "Next")),
        ],
      ],
      "resumes ordered siblings after an unindented note": [
        "1. Step 1\nNote\n2. Step 2\n3. Step 3",
        [list(step(1, "Step 1")), p("Note"), list(step(2, "Step 2"), step(3, "Step 3"))],
      ],
      "keeps a tight nested bullet under its ordered parent": [
        "1. Parent\n   - Child\n2. Next",
        [list(ordered(1, p("Parent"), list(bullet("Child"))), step(2, "Next"))],
      ],
      "resumes a numbered list after a note on a bullet item": [
        "- First\nNote\n2. Second",
        [{ type: "list" }, p("Note"), list(step(2, "Second"))],
      ],
      "keeps a leading triple-backtick inline code span in its table cell": [
        "A|B\n---|---\n```a`b``` | OK\nTail",
        [grid(["A", "B"], [code("a`b"), "OK"]), p("Tail")],
      ],
      "does not let unmatched inline HTML in different rows hide intervening cells": [
        "A|B\n---|---\n| <b>open | 1 |\nwest | 2\n| tail</b> done | 3 |\nTail",
        [rowsOf("|", "|", "west|2", "|"), p("Tail")],
      ],
      "keeps a quoted table and tail in one quote under a two-digit item": [
        "10. Parent\n\n    > A | B\n    > --- | ---\n    > 1 | 2\n    > Tail",
        [list(ordered(10, p("Parent"), quote({ type: "table" }, p("Tail"))))],
      ],
      "keeps a nested bullet under a resumed zero-padded marker": [
        "1. First\nNote\n02. Next\n\n       - Child\n3. End",
        [
          list({ value: 1 }),
          p("Note"),
          list(ordered(2, p("Next"), list(bullet("Child"))), { value: 3 }),
        ],
      ],
      "retains tab-indented code when an ordered list restarts": [
        "9. First\nNote\n1. Next\n\n\t   literal\n1. End",
        [
          list({ value: 9 }),
          p("Note"),
          list(ordered(1, p("Next"), pre("literal")), step(2, "End")),
        ],
      ],
      "keeps the marker tab and its code when restarting a list": [
        "9. First\nNote\n1.\tNext\n\n        literal\n1. End",
        [
          list({ value: 9 }),
          p("Note"),
          list(ordered(1, p("Next"), pre("literal")), step(2, "End")),
        ],
      ],
      "keeps a separated spoiler between dashes outside a table": [
        table + "\n\n—||12||—",
        [{ type: "table" }, p(["—", spoiler("12"), "—"])],
      ],
      "retains compact empty cells between literal globs in other rows": [
        "Pattern|Region|Count|Owner|Status\n---|---|---|---|---\n*foo|East|10|Alice|Open\nNorth||12||OK\nbar*|West|14|Bob|Closed\nTail",
        [
          rowsOf(
            "Pattern|Region|Count|Owner|Status",
            "*foo|East|10|Alice|Open",
            "North||12||OK",
            "bar*|West|14|Bob|Closed",
          ),
          p("Tail"),
        ],
      ],
      "keeps repeated tables and tails inside a single quoted item": [
        "> 10. Parent\n>\n>     A|B\n>     ---|---\n>     1|2\n>     Tail one\n>\n>     C|D\n>     ---|---\n>     3|4\n>     Tail two",
        [
          quote(
            list(
              ordered(
                10,
                p("Parent"),
                sampleTable,
                p("Tail one"),
                rowsOf("C|D", "3|4"),
                p("Tail two"),
              ),
            ),
          ),
        ],
      ],
      "keeps the full relative tab width of code beneath a promoted bullet": [
        "- Parent\n  - First\n**Section**\n  - Second\n\n    \tliteral\n  - Third",
        [{ type: "list" }, section, list(itemBlocks(p("Second"), pre("literal")), bullet("Third"))],
      ],
      "preserves the content column of a promoted tab-padded marker": [
        "- Parent\n  - First\n**Section**\n  -\tSecond\n    - Child\n  - Third",
        [
          { type: "list" },
          section,
          list(itemBlocks(p("Second"), list(bullet("Child"))), bullet("Third")),
        ],
      ],
      "stops removing a deeper parent indent when its original range ends": [
        "10. Parent\n    - First\n      - Inner\n**Section**\n      - Second\n    - Third",
        [{ type: "list" }, section, list(bullet("Second"), bullet("Third"))],
      ],
      "preserves every tab-padded marker on a promoted line": [
        "- Parent\n  - First\n**Section**\n  -\t-\tSecond\n\n            literal\n  - Third",
        [
          { type: "list" },
          section,
          list(itemBlocks(list(itemBlocks(p("Second"), pre("literal")))), bullet("Third")),
        ],
      ],
      "separates the tail of a table exposed by list repair": [
        "- Item\n" + table + "\nTail",
        [list(bullet("Item")), sampleTable, p("Tail")],
      ],
      "treats a zero-width no-break space as text, not list indentation": [
        "- First\n\uFEFF**Section**\n- Next",
        [list(bullet("First")), section, list(bullet("Next"))],
      ],
      "preserves a literal tab after a partially consumed tab in a promoted fence": [
        "- Parent\n  - First\n**Section**\n  - Second\n      ~~~\n    \t\tvalue\n      ~~~\n  - Third",
        [
          { type: "list" },
          section,
          list(itemBlocks(p("Second"), pre("  \tvalue")), bullet("Third")),
        ],
      ],
      "protects quoted multiline spoilers": [
        "> A|B|C|D\n> ---|---|---|---\n> ||12|OK|Yes|\n> |23|45|67||\n> Tail",
        [quote(rowsOf("A|B|C|D"), p([spoiler("12|OK|Yes|\n|23|45|67"), "\nTail"]))],
      ],
      "retains quoted empty edge cells when explicitly framed": [
        "> A|B|C|D\n> ---|---|---|---\n> | |12|OK|Yes|\n> |23|45|67| |\n> Tail",
        [quote(rowsOf("|||", "|12|OK|Yes", "23|45|67|"), p("Tail"))],
      ],
      "keeps an existing ordered-list table after releasing the previous table's tail": [
        "A|B\n---|---\n1|2\nFirst\n10. A|B\n    ---|---\n    1|2\n    Tail",
        [rowsOf("|", "|"), p("First"), list(ordered(10, rowsOf("|", "|"), p("Tail")))],
      ],
      "does not let a literal table example span an unrelated list": [
        "Token|Meaning\n---|---\nOpen|<b>\n\n- First\n**Section**\n- Second\n\nClose with </b>.",
        [
          rowsOf("Token|Meaning", "Open|<b>"),
          list(bullet("First")),
          section,
          list(bullet("Second")),
          p("Close with </b>."),
        ],
      ],
      "keeps indented code after two tabs on a promoted list marker": [
        "- Parent\n  - First\n**Section**\n  -\t\tSecond\n  - Third",
        [{ type: "list" }, section, list(itemBlocks(pre("Second")), bullet("Third"))],
      ],
    } satisfies Record<string, [string, unknown[]]>),
  )("%s", (_name, [source, expected]) => {
    expect(rich(source).blocks).toMatchObject(expected);
  });
  it.each(
    Object.entries({
      "isolates a list, a fenced example and following prose": [
        "- Before\n~~~\n| a |\n|---|\n- x\n~~~\n  First\nSecond",
        [list(bullet("Before")), pre("| a |\n|---|\n- x"), p("First\nSecond")],
      ],
      "preserves quote continuation indented inside a list item": [
        "- > first\n  > second",
        [list(itemBlocks(quote(p("first\nsecond"))))],
      ],
      "removes only the outer quote prefix when finding a list tail": [
        "> - > first\n>   > second\n> Tail",
        [quote(list(bullet("first\nsecond")), p("Tail"))],
      ],
      "does not manufacture a table by dedenting a delimiter": [
        " A | B\n    --- | ---\nTail",
        [p("A | B\n--- | ---\nTail")],
      ],
      "retains a CJK-friendly italic span across a newline": [
        "- 前*斜\n体：*后\nOutside",
        [list(itemBlocks(p(["前", { type: "italic", text: "斜\n体：" }, "后"]))), p("Outside")],
      ],
      "preserves multiline preformatted HTML in a rich list": [
        "- <pre>alpha\nbeta</pre>\nOutside",
        [list(itemBlocks(pre("alpha\nbeta"))), p("Outside")],
      ],
      "does not pair tags printed inside separate code examples": [
        "- Type <code><b></code>\n**Section 2**\nThen type <code></b></code>\n- Next item",
        [
          list(itemBlocks(p(["Type ", code("<b>")]))),
          p([bold("Section 2"), "\nThen type ", code("</b>")]),
          list(bullet("Next item")),
        ],
      ],
      "checks the parent paragraph after returning from a nested list": [
        "- Parent\n  - Child\n\n  Back at parent level\n**Section**\n- Next",
        [
          list(itemBlocks(p("Parent"), list(bullet("Child")), p("Back at parent level"))),
          section,
          list(bullet("Next")),
        ],
      ],
      "does not pair literal operators inside different code elements as spoilers": [
        "- Run <code>a || b</code>\n**Section 2**\nThen run <code>c || d</code>\n- Next item",
        [
          list(itemBlocks(p(["Run ", code("a || b")]))),
          p([bold("Section 2"), "\nThen run ", code("c || d")]),
          list(bullet("Next item")),
        ],
      ],
      "respects a tab before a nested quote marker": [
        "> > - First\n> \t> **Section**\n> > - Next",
        [quote(list(bullet("First")), section, list(bullet("Next")))],
      ],
      "keeps the parsed literal body when a pre contains a list-shaped paragraph": [
        "<pre>\n\n- example\nwrapped\n\n</pre>",
        [pre("\n\n• example\nwrapped\n\n")],
      ],
      "keeps a balanced HTML span in one loose item across paragraphs": [
        "- <b>first\n\n  second\nthird</b>\n- Next",
        [list(itemBlocks(p("<b>first"), p(["\n", "second\nthird</b>"])), bullet("Next"))],
      ],
      "keeps separate quoted HTML examples from owning an intervening list": [
        "> Open bold with <b>.\n\n- First\n**Section**\n- Next\n\n> Close bold with </b>.",
        [
          quote(p("Open bold with <b>.")),
          list(bullet("First")),
          section,
          list(bullet("Next")),
          quote(p("Close bold with </b>.")),
        ],
      ],
      "keeps multiline HTML quotes inside their list item and prose outside": [
        "- <blockquote>First\nSecond</blockquote>\nOutside",
        [list(itemBlocks(quote(p("First\nSecond")))), p("Outside")],
      ],
    } satisfies Record<string, [string, unknown[]]>),
  )("%s", (_name, [source, expected]) => {
    expect(rich(source).blocks).toEqual(expected);
  });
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
    const separated = rich(before + "\n\n" + after);
    expect(rich(before + "\n" + after)).toEqual(separated);
  });
  it("separates repeated tables without treating the one-column delimiter as prose", () => {
    const single = "| A |\n---\n| 1 |";
    const source = [table, "First", single, "Second"].join("\r\n");
    expect(rich(source).blocks).toMatchObject([
      rowsOf("|", "|"),
      p("First"),
      rowsOf("", "1"),
      p("Second"),
    ]);
  });
  it("leaves apparent boundaries inside fenced code and legacy HTML alone", () => {
    const source = table + "\nPlain tail.\n- Item\n**Section**";
    expect(rich("~~~\n" + source + "\n~~~").blocks).toEqual([{ type: "pre", text: source }]);
    expect(legacy(source)).toBe(table + "\nPlain tail.\n\n• Item\n<b>Section</b>");
  });
  it.each(["1. Para\n\n   Para 2", "- Parent\n\n  - Child\n\n    Para 2"])(
    "ends a loose item after %s",
    (item) => {
      expect(rich(item + "\n**Heading**").blocks).toEqual([
        ...rich(item).blocks,
        p(bold("Heading")),
      ]);
    },
  );
  it.each(["- - -", "* * *"])("does not open a list at the thematic break %s", (rule) => {
    expect(rich(rule + "\n  First\nSecond").blocks).toEqual([p("───"), p(["\n", "First\nSecond"])]);
  });
  it.each(["> a | b\ncontinued", "- `a | b`\n  continued"])("ends the table before %s", (next) => {
    expect(rich(table + "\n" + next).blocks).toEqual([...rich(table).blocks, ...rich(next).blocks]);
  });
  it("does not normalize pipe text with tables off", () => {
    const source = table + "\nTail";
    expect(rich(source, { tableMode: "off" }).blocks).toEqual([p(source)]);
    expect(legacy(source, { tableMode: "off" })).toBe(source);
  });
  it.each([
    ["details", "<details><summary>Title</summary>"],
    ["blockquote", "<blockquote expandable>"],
  ])("keeps the table and list tails inside the %s body", (type, open) => {
    const source = open + "\n\n" + table + "\nTail\n\n- Item\n**Next**\n\n</" + type + ">";
    expect(rich(source).blocks).toMatchObject([
      {
        type,
        blocks: [{ type: "table" }, p("Tail"), p(["\n", "• Item"]), p(["\n", bold("Next")])],
      },
    ]);
  });
  it.each(modes)(
    "preserves quoted %s table boundaries and rejects invalid headers",
    (tableMode) => {
      const quoted = "> " + table.replaceAll("\n", "\n> ");
      const invalid = "A | B\n---|---|---\nTail";
      const render = (text: string) => [rich(text, { tableMode }), legacy(text, { tableMode })];
      expect(render(quoted + "\n> Tail")).toEqual(render(quoted + "\n>\n> Tail"));
      expect(render(invalid)).toMatchObject([itemBlocks(p(invalid)), invalid]);
    },
  );
  it.each(["Use \\| to escape a pipe.", "Result: ||hidden||", "Use `a | b` here."])(
    "keeps inline pipes in prose: %s",
    (tail) => {
      expect(rich(table + "\n" + tail).blocks).toEqual([
        ...rich(table).blocks,
        ...rich(tail).blocks,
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
    expect(rich(item + "\nOutside").blocks).toEqual([...rich(item).blocks, p("Outside")]);
  });
  it.each([
    "Tail\n`inline\ncode`",
    "`inline\ncode`\nTail",
    'Tail\n[Open](https://example.test/\n"title")',
  ])("does not move the list boundary when the tail collapses a newline: %s", (tail) => {
    expect(rich("- First\n" + tail)).toEqual(rich("- First\n\n" + tail));
  });
  it.each(["- First", "1. First", table.replaceAll("\n", "\n> ")])(
    "keeps a compactly quoted tail beside %s",
    (body) => {
      const source = "> " + body;
      expect(rich(source + "\n>Tail").blocks).toEqual(rich(source + "\n>\n> Tail").blocks);
    },
  );
  it.each([
    ["A|B|C|D\n---|---|---|---", "Result: ||hidden||"],
    ["A|B|C\n---|---|---", "||hidden||"],
  ])("does not count spoiler delimiters as empty cells in %s", (header, tail) => {
    expect(rich(header + "\n" + tail)).toEqual(rich(header + "\n\n" + tail));
  });
  it.each(["[Open](\nhttps://example.test)", "[Open](\nhttps://example.test\n)"])(
    "releases the complete multiline link %s",
    (tail) => {
      expect(rich("- First\n" + tail).blocks).toEqual([list(bullet("First")), p(url("Open"))]);
    },
  );
  it.each(["||", "~~"])("never pairs %s across a heading", (mark) => {
    const item = "- A " + mark + " B";
    const tail = "Tail\n# C " + mark + " D";
    expect(rich(item + "\n" + tail)).toEqual(rich(item + "\n\n" + tail));
  });
  it.each(["Status:||hidden||", "Read [A | B](https://example.test)", "Use <b>A | B</b>"])(
    "keeps %s as formatted prose after a table",
    (tail) => {
      for (const tableMode of modes) {
        const source = table + "\n" + tail;
        const explicit = table + "\n\n" + tail;
        compareMode(source, explicit, tableMode);
      }
    },
  );
  it.each(["<b>Build\nstatus</b>", '<a href="https://example.test">Open\nreport</a>'])(
    "keeps a multiline HTML span inside its list item: %s",
    (label) => {
      expect(rich("- " + label + "\nOutside").blocks).toEqual([
        ...rich("- " + label).blocks,
        p("Outside"),
      ]);
    },
  );
  it.each([
    ["- Use ~~ for strikethrough", "Outside also mentions ~~"],
    ["- A ~~ B", "Tail ~~ C"],
    ["- ~~first\nsecond~~", "Outside"],
  ])("respects actual strikethrough formatting in %s", (item, tail) => {
    expect(rich(item + "\n" + tail)).toEqual(rich(item + "\n\n" + tail));
  });
  it.each(modes)("retains document context for %s tables", (tableMode) => {
    for (const [before, after] of [
      ["A|B|C|D|E\n---|---|---|---|---", "Result: ||hidden||."],
      [table, "Read [A | B][doc].\n\n[doc]: https://example.test"],
      ["10. Report\n\n    |A|B|\n    |---|---|\n    |1|2|", "    Tail"],
    ] as const) {
      const source = before + "\n" + after;
      const explicit = before + "\n\n" + after;
      compareMode(source, explicit, tableMode);
    }
  });
  it.each([table, "- Item"])("recognizes CR-only line endings after %s", (before) => {
    const source = before.replaceAll("\n", "\r") + "\rTail";
    expect(rich(source)).toEqual(rich(before + "\n\nTail"));
  });
  it("keeps all four reported trailing lines outside a four-column table", () => {
    const header = "A|B|C|D\n---|---|---|---\n";
    const tail = "**1.** First\n**2.** Second\n**3.** Third\nPlain tail.";
    const result = rich(header + "1|2|3|4\n".repeat(4) + tail);
    expect(result.blocks).toMatchObject([
      { type: "table", cells: Array.from({ length: 5 }, () => [{}, {}, {}, {}]) },
      ...rich(tail).blocks,
    ]);
  });
  it("keeps a spoiler spanning a link label and its following line inside the item", () => {
    const result = rich("- [A ||B](https://example.test)\nC||\nOutside");
    expect(result.blocks).toEqual([
      list(itemBlocks(p([url(["A ", spoiler("B")]), spoiler("\nC")]))),
      p("Outside"),
    ]);
  });
  it("keeps outer HTML ownership after the inner tag of the same name closes", () => {
    const item = "- <b>Build <b>green</b>\nstatus</b>";
    expect(rich(item + "\nOutside").blocks).toEqual([
      ...rich(item.replace("\n", "\n  ")).blocks,
      p("Outside"),
    ]);
  });
  it.each(["\\", "  "])("preserves a hard break with %j before releasing list prose", (marker) => {
    const source = "- First" + marker + "\nsecond\nOutside";
    expect(rich(source).blocks).toEqual([list(bullet("First\nsecond")), p("Outside")]);
  });
  it.each(modes)("prevents inline markup from crossing %s table rows", (tableMode) => {
    const start = "| A | B |\n|---|---|\n| open ~~text | 1 |\n";
    const end = "| tail~~ done | 3 |\n";
    const source = start + "west | 2\n" + end + "Tail";
    const explicit = start + "| west | 2 |\n" + end + "\nTail";
    compareMode(source, explicit, tableMode);
    if (tableMode === "block") {
      expect(rich(source).blocks).toMatchObject([rowsOf("|", "|", "west|2", "|"), p("Tail")]);
    }
  });
  it.each([1, 4])("honors a restart after a note in item %i", (start) => {
    const source = start + ". First\nNote\n1. Second\n1. Third";
    expect(rich(source).blocks).toMatchObject([
      list(step(start, "First")),
      p("Note"),
      list(step(1, "Second"), step(2, "Third")),
    ]);
    expect(legacy(source)).toBe(
      start + ". First\nNote\n" + (start + 1) + ". Second\n" + (start + 2) + ". Third",
    );
  });
  it.each([1, 10])("retains a nested child when reopening at %i", (start) => {
    const source =
      "9. First\nNote\n" +
      start +
      ". Next\n" +
      " ".repeat(String(start).length + 2) +
      "- Child\n1. End";
    const result = rich(source);
    expect(result.blocks).toMatchObject([
      list(step(9, "First")),
      p("Note"),
      list(ordered(start, p("Next"), list(bullet("Child"))), step(start + 1, "End")),
    ]);
    expect(result.plainText).toContain(start + ". Next");
  });
  it.each(modes)("prevents links and code from consuming independent %s rows", (tableMode) => {
    for (const [rows, framed] of [
      [
        "Stable|0\n[docs | 1\nhere](https://example.test) | 2",
        "| Stable | 0 |\n| [docs | 1 |\n| here](https://example.test) | 2 |",
      ],
      [
        "+|plus\n|`|backtick|\nx|letter\n|`|backtick|",
        "| + | plus |\n| ` | backtick |\n| x | letter |\n| ` | backtick |",
      ],
    ] as const) {
      const header = "Token|Meaning\n---|---\n";
      const source = header + rows + "\nTail";
      const explicit = header + framed + "\n\nTail";
      compareMode(source, explicit, tableMode);
    }
  });
  it("does not shift a multiline section into a list after collapsed inline code", () => {
    const item = "- `a\nb`";
    const tail = "**Section\nTwo**\nTail";
    expect(rich(item + "\n" + tail)).toEqual(rich(item + "\n\n" + tail));
  });
  it("distinguishes a restart from an uninterrupted list past the marker limit", () => {
    const result = rich("999999999. First\nNote\n1. Next");
    expect(result.blocks).toMatchObject([
      list(step(999999999, "First")),
      p("Note"),
      list(step(1, "Next")),
    ]);
    expect(result.plainText).toContain("1. Next");
    expect(rich("999999999. First\n1. Next").blocks).toMatchObject([
      list(step(999999999, "First"), step(1000000000, "Next")),
    ]);
  });
  it.each(["Use `a | b\nc` here.", "结果: ||完成||。", "Result: ||A | B||"])(
    "protects table-adjacent inline content: %s",
    (tail) => {
      for (const tableMode of modes) {
        const source = table + "\n" + tail;
        const explicit = table + "\n\n" + tail;
        compareMode(source, explicit, tableMode);
      }
    },
  );
  it("keeps the source restart when a deep list forces flattening", () => {
    const deep = Array.from({ length: 16 }, (_, i) => "> " + "  ".repeat(i) + "- nested").join(
      "\n",
    );
    const result = rich("9. First\nNote\n1. **Next**\n\n" + deep);
    expect(result.degradationReasons).toContain("list-limit");
    expect(result.plainText).toContain("1. Next");
    expect(inputRichBlocksToPlainText(result.blocks)).toContain("1. Next");
    expect(JSON.stringify(result.blocks)).toContain('"type":"bold","text":"Next"');
  });
  it.each(modes)("preserves literal delimiters in %s cells", (tableMode) => {
    for (const [header, rows, framed, tail] of [
      [
        "Name|Symbol\n---|---",
        "Open|`\nPlus|+\nClose|`",
        "| Open | ` |\n| Plus | + |\n| Close | ` |",
        "Tail",
      ],
      ["A|B\n---|---", "|`|backtick|", "| ` | backtick |", "Use ` as a literal character."],
      [
        "A|B|C|D|E\n---|---|---|---|---",
        "1|2|3|4|5\n—||12||—\n6|7|8|9|10",
        "1|2|3|4|5\n| — | | 12 | | — |\n6|7|8|9|10",
        "Tail",
      ],
    ] as const) {
      const source = [header, rows, tail].join("\n");
      const explicit = [header, framed, "", tail].join("\n");
      compareMode(source, explicit, tableMode);
    }
  });
  it("releases a section after a newly exposed list in the same pass", () => {
    const source = "- First\nNote\n  - Second\n**Section**\n  - Third";
    const single = (text: string) => list(itemBlocks(p(text)));
    expect(rich(source).blocks).toEqual([
      single("First"),
      p("Note"),
      single("Second"),
      section,
      single("Third"),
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
    const lines = rows.map((row) => "|" + row.join("|") + "|");
    lines.splice(1, 0, "---|---");
    const source = [...lines, "Tail"].join("\n");
    expect(rich(source).blocks).toMatchObject([
      { type: "table", cells: rows.map((row) => row.map((text) => ({ text }))) },
      p("Tail"),
    ]);
    const separated = [...lines, "", "Tail"].join("\n");
    for (const tableMode of modes) {
      const html = legacy(source, { tableMode });
      expect(html).toEqual(legacy(separated, { tableMode }));
      expect(html).toMatch(/Tail$/u);
      expect(rich(source, { tableMode }).blocks.at(-1)).toEqual(
        tableMode === "bullets" ? p(["\n", "Tail"]) : p("Tail"),
      );
    }
  });
  it("preserves framed rows between an HTML example and a closing tag in prose", () => {
    const rows = "Name|Example\n---|---\nOpen|<b>\n| West | 2 |\n| East | 3 |";
    const tail = "Close with </b>.";
    const source = rows + "\n" + tail;
    expect(rich(source).blocks).toMatchObject([
      rowsOf("Name|Example", "Open|<b>", "West|2", "East|3"),
      p(tail),
    ]);
    for (const tableMode of modes) {
      const separated = rows + "\n\n" + tail;
      compareMode(source, separated, tableMode);
    }
  });
  it("preserves the delimiter in a second table that starts a quote", () => {
    const tables = "A|B\n---|---\n1|2\n> | C |\n> ---\n> | D |";
    const source = tables + "\n> Tail";
    expect(rich(source).blocks).toMatchObject([sampleTable, quote(rowsOf("C", "D"), p("Tail"))]);
    for (const tableMode of ["block", "bullets", "code"] as const) {
      const explicit = tables + "\n>\n> Tail";
      compareMode(source, explicit, tableMode);
    }
  });
  it("resumes nested ordered siblings exposed by an unindented section", () => {
    const source = "- Parent\n  1. First\n**Section**\n  2. Second\n  3. Third";
    const numbered = (value: number, text: string) => ({
      value,
      type: "1",
      blocks: [p(text)],
    });
    expect(rich(source).blocks).toEqual([
      list(itemBlocks(p("Parent"), list(numbered(1, "First")))),
      section,
      list(numbered(2, "Second"), numbered(3, "Third")),
    ]);
  });
  it.each(["Result: ||hidden||🚀", "Result: 🚀||hidden||"])(
    "uses a whole Unicode symbol at the spoiler boundary in %s",
    (tail) => {
      const expected = tail.startsWith("Result: 🚀")
        ? ["Result: 🚀", spoiler("hidden")]
        : ["Result: ", spoiler("hidden"), "🚀"];
      expect(rich(table + "\n" + tail).blocks).toMatchObject([
        { type: "table" },
        { type: "paragraph", text: expected },
      ]);
    },
  );
  it.each(modes)("keeps compact %s rows independent of inline and quote context", (tableMode) => {
    const header = "A|B\n---|---\n";
    const source = header + "|foo`bar|1|\n|last|a`b|\n2|3\nTail";
    const explicit = header + "|foo`bar|1|\n|last|a`b|\n|2|3|\n\nTail";
    const quoted =
      "> A|B|C|D|E\n> ---|---|---|---|---\n> 1|2|3|4|5\n> —||12||—\n> 6|7|8|9|10\n> Tail";
    const framed = quoted.replace("—||12||—", "| — | | 12 | | — |").replace("> Tail", ">\n> Tail");
    for (const [raw, separated] of [
      [source, explicit],
      [quoted, framed],
    ] as const) {
      compareMode(raw, separated, tableMode);
    }
    if (tableMode === "block") {
      expect(rich(source).blocks).toMatchObject([
        rowsOf("A|B", "foo`bar|1", "last|a`b", "2|3"),
        p("Tail"),
      ]);
      expect(rich(quoted).blocks).toMatchObject([
        quote(
          {
            type: "table",
            cells: [
              expect.any(Array),
              expect.any(Array),
              [{ text: "—" }, {}, { text: "12" }, {}, { text: "—" }],
              expect.any(Array),
            ],
          },
          p("Tail"),
        ),
      ]);
    }
  });
  it.each(["", "\nTail"])(
    "distinguishes a multiline code span from framed literal cells before %j",
    (tail) => {
      const head = "A|B\n---|---\n0|0";
      const content = "foo`bar|1\nlast|a`b" + tail;
      checkTable(
        head + "\n" + content,
        head + "\n\n" + content,
        rowsOf("A|B", "0|0"),
        p(["foo", code("bar|1 last|a"), "b" + tail]),
      );
      const framed = head + "\n| foo`bar | 1 |\n| last | a`b |";
      checkTable(
        framed + tail,
        framed + (tail ? "\n" + tail : ""),
        rowsOf("A|B", "0|0", "foo`bar|1", "last|a`b"),
        ...(tail ? [p("Tail")] : []),
      );
    },
  );
  it.each(["ordered", "bullet"])(
    "preserves promoted %s items beyond root code indentation",
    (kind) => {
      const marker = (n: number) => (kind === "ordered" ? n + "." : "-");
      const item = (n: number, text: string) => ({
        blocks: [p(text)],
        ...(kind === "ordered" ? { type: "1", value: n } : {}),
      });
      const source = [
        "10. Parent",
        "    " + marker(1) + " First",
        "**Section**",
        "    " + marker(2) + " Second",
        "    " + marker(3) + " Third",
      ].join("\n");
      expect(rich(source).blocks).toEqual([
        list(numberedItem(10, p("Parent"), list(item(1, "First")))),
        section,
        list(item(2, "Second"), item(3, "Third")),
      ]);
    },
  );
  it.each([
    ["    ", "\t"],
    ["\t", "    "],
  ])("promotes equal-column siblings indented with %j and %j", (second, third) => {
    const source =
      "10. Parent\n    - First\n**Section**\n" + second + "- Second\n" + third + "- Third";
    expect(rich(source).blocks).toMatchObject([
      list(ordered(10, p("Parent"), list(bullet("First")))),
      section,
      list(bullet("Second"), bullet("Third")),
    ]);
  });
  it.each(["code", "pre"])("keeps independent rows between literal %s tag cells", (tag) => {
    const rows =
      "Name|Example\n---|---\nOpen|<" + tag + ">\n| West | 2 |\n| East | 3 |\nClose|</" + tag + ">";
    const source = rows + "\nTail";
    expect(rich(source).blocks).toMatchObject([
      grid(
        ["Name", "Example"],
        ["Open", "<" + tag + ">"],
        ["West", "2"],
        ["East", "3"],
        ["Close", "</" + tag + ">"],
      ),
      p("Tail"),
    ]);
    compareModes(source, rows + "\n\nTail");
  });
  it.each(["", "\n", "  \n\n"])(
    "preserves same-line children after a section followed by %j",
    (gap) => {
      const source = "10. Parent\n    - First\n**Section**\n" + gap + "    - - Second\n    - Third";
      expect(rich(source).blocks).toMatchObject([
        list(ordered(10, p("Parent"), list(bullet("First")))),
        section,
        list(itemBlocks(list(bullet("Second"))), bullet("Third")),
      ]);
    },
  );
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
    expect(rich(source).blocks).toMatchObject([
      { type: "list" },
      section,
      list(itemBlocks(p("Second"), pre("\treturn 1")), bullet("Third")),
    ]);
  });
  it.each([
    ["~~~js\nreturn 1\n~~~", { type: "pre", language: "js", text: "return 1" }],
    ["Body text", { type: "paragraph", text: ["\n", "Body text"] }],
    [table, sampleTable],
  ] as const)("retains the block type after a released section: %s", (body, block) => {
    const source = "10. Item\n**Section**\n\n    " + body.replaceAll("\n", "\n    ") + "\n11. Next";
    expect(rich(source).blocks).toMatchObject([
      list(step(10, "Item")),
      section,
      block,
      list(step(11, "Next")),
    ]);
  });
  it.each(["bullet", "ordered"])(
    "keeps %s siblings when promoted indentation decreases",
    (kind) => {
      const marker = (n: number) => (kind === "ordered" ? n + "." : "-");
      const item = (n: number, text: string) => ({
        blocks: [p(text)],
        ...(kind === "ordered" ? { type: "1", value: n } : {}),
      });
      const source = [
        "10. Parent",
        "    " + marker(1) + " First",
        "**Section**",
        "     " + marker(2) + " Second",
        "    " + marker(3) + " Third",
      ].join("\n");
      expect(rich(source).blocks).toEqual([
        list(numberedItem(10, p("Parent"), list(item(1, "First")))),
        section,
        list(item(2, "Second"), item(3, "Third")),
      ]);
    },
  );
  it.each(["- First", "10. First"])(
    "retains indentation left by a tab after the quote for %s",
    (first) => {
      const source = "> " + first + "\n>\tcontinued\n> Outside";
      const result = rich(source);
      expect(result).toEqual(rich(source.replace(">\t", ">   ")));
      expect(result.blocks).toMatchObject([quote(list(bullet("First\ncontinued")), p("Outside"))]);
    },
  );
  it("preserves framed rows between literal HTML comment tokens", () => {
    const rows =
      "| Token | Meaning |\n|---|---|\n| <!-- | Comment opener |\n| # | Hash |\n| --> | Comment closer |";
    const source = rows + "\nTail";
    expect(rich(source).blocks).toMatchObject([
      rowsOf("Token|Meaning", "<!--|Comment opener", "#|Hash", "-->|Comment closer"),
      p("Tail"),
    ]);
    compareModes(source, rows + "\n\nTail");
  });
  it("keeps the complete link when both label lines contain pipes", () => {
    const rows = "A|B\n---|---\n1|2";
    const link = "[Build | test\nDeploy | release](\nhttps://example.test)";
    const source = rows + "\n" + link;
    checkTable(source, rows + "\n\n" + link, sampleTable, p(url("Build | test\nDeploy | release")));
  });
  it("ends a one-column table on a bare line even before another framed row", () => {
    const rows = "| Item |\n| --- |\n| Apple |";
    const tail = "Banana\n| Cherry |\nTail";
    const source = rows + "\n" + tail;
    checkTable(source, rows + "\n\n" + tail, rowsOf("Item", "Apple"), p(tail));
    expect(rich(source + "\n| Other |\n| --- |\n| Plum |").blocks).toMatchObject([
      rowsOf("Item", "Apple"),
      p(tail),
      rowsOf("Other", "Plum"),
    ]);
    expect(rich(rows + "\n| Banana |\n| Cherry |\nTail").blocks).toMatchObject([
      rowsOf("Item", "Apple", "Banana", "Cherry"),
      p("Tail"),
    ]);
  });
  it.each(["3|4", "|3|4|"])("does not reclaim %s after prose", (row) => {
    const rows = "A|B\n---|---\n1|2";
    const tail = "Only first cell\n" + row + "\nTail";
    checkTable(rows + "\n" + tail, rows + "\n\n" + tail, sampleTable, p(tail));
    expect(rich(rows + "\n| Only first cell | |\n" + row + "\nTail").blocks).toMatchObject([
      rowsOf("A|B", "1|2", "Only first cell|", "3|4"),
      p("Tail"),
    ]);
  });
  it.each(["| Cherry\n| Date", "Cherry |\nDate |"])(
    "separates one-sided rows following prose: %s",
    (next) => {
      const rows = "| Item |\n| --- |\n| Apple |";
      const tail = "Banana\n" + next + "\nTail";
      checkTable(rows + "\n" + tail, rows + "\n\n" + tail, rowsOf("Item", "Apple"), p(tail));
      checkTable(
        rows + "\n| Banana |\n" + next + "\nTail",
        rows + "\n| Banana |\n| Cherry |\n| Date |\n\nTail",
        rowsOf("Item", "Apple", "Banana", "Cherry", "Date"),
        p("Tail"),
      );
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
    expect(rich(source).blocks).toMatchObject([rowsOf("|", "|"), { type: "paragraph" }]);
    compareModes(source, explicit);
  });
  it.each(["| | |", "| --- |", "| --- | --- | --- |", "| -- | : |"])(
    "does not split a table before a row resembling a delimiter: %s",
    (row) => {
      const rows = "A|B\n---|---\n1|2";
      const tail = "Only first cell\n3|4\n" + row + "\n5|6\nTail";
      checkTable(rows + "\n" + tail, rows + "\n\n" + tail, sampleTable, p(tail));
      const framed = rows + "\n| Only first cell | |\n3|4\n" + row + "\n5|6";
      checkTable(
        framed + "\nTail",
        framed + "\n\nTail",
        rowsOf("A|B", "1|2", "Only first cell|", "3|4", "|", "5|6"),
        p("Tail"),
      );
    },
  );
  it.each(["| West | 2 |\n| East | 3 |", "West|2\nEast|3"])(
    "keeps %s inside balanced HTML unless the opener is framed",
    (middle) => {
      const head = "Example|Description\n---|---";
      const body = "|Bold opener\n" + middle + "\nClose bold with ";
      const tail = "<b>" + body + "</b>.";
      checkTable(
        head + "\n" + tail,
        head + "\n\n" + tail,
        rowsOf("Example|Description"),
        p([bold(body), "."]),
      );
      const rows = head + "\n|<b>|Bold opener|\n" + middle;
      checkTable(
        rows + "\nClose bold with </b>.",
        rows + "\n\nClose bold with </b>.",
        rowsOf("Example|Description", "<b>|Bold opener", "West|2", "East|3"),
        p("Close bold with </b>."),
      );
    },
  );
  it("preserves a multiline HTML span with pipes on both lines", () => {
    const tail = "<b>Build | test\nDeploy | release\nstatus</b>";
    checkTable(
      table + "\n" + tail,
      table + "\n\n" + tail,
      sampleTable,
      p(bold("Build | test\nDeploy | release\nstatus")),
    );
  });
  it.each(["", "\nTail"])(
    "retains compact rows between literal comment delimiters before %j",
    (tail) => {
      const rows = "Token|Meaning\n---|---\n<!--|Comment opener\n| # | Hash\nComment closer|-->";
      const source = rows + tail;
      expect(rich(source).blocks).toMatchObject([
        rowsOf("Token|Meaning", "<!--|Comment opener", "#|Hash", "Comment closer|-->"),
        ...(tail ? [p("Tail")] : []),
      ]);
      const explicit =
        "| Token | Meaning |\n|---|---|\n| <!-- | Comment opener |\n| # | Hash |\n| Comment closer | --> |" +
        (tail ? "\n\nTail" : "");
      compareModes(source, explicit);
    },
  );
  it("keeps a multiline spoiler with an interior pipe outside the table", () => {
    const rows = "A|B\n---|---\n1|2";
    const tail = "Result: ||Build | test\nand check the logs||.\nTail";
    const source = rows + "\n" + tail;
    expect(rich(source).blocks).toMatchObject([
      sampleTable,
      p(["Result: ", spoiler("Build | test\nand check the logs"), ".\nTail"]),
    ]);
    compareModes(source, rows + "\n\n" + tail);
  });
  it.each(["| 1 | 2 | 3 |", "1|2|3"])("keeps %s inside a multiline spoiler", (middle) => {
    const head = "A|B|C\n---|---|---";
    const tail = "North ||Open\n" + middle + "\nSouth|| West\nTail";
    checkTable(
      head + "\n" + tail,
      head + "\n\n" + tail,
      rowsOf("A|B|C"),
      p(["North ", spoiler("Open\n" + middle + "\nSouth"), " West\nTail"]),
    );
    expect(
      rich(head + "\n|North ||Open|\n" + middle + "\n|South|| West|\nTail").blocks,
    ).toMatchObject([rowsOf("A|B|C", "North||Open", "1|2|3", "South||West"), p("Tail")]);
  });
  it.each(["", "\nClose with </b>."])(
    "isolates a table header's HTML example from its body before %j",
    (tail) => {
      const rows = "Opening <b> tag | Meaning\n--- | ---\nAlpha | First\nBeta | Second";
      const source = rows + tail;
      expect(rich(source).blocks).toMatchObject([
        rowsOf("Opening <b> tag|Meaning", "Alpha|First", "Beta|Second"),
        ...(tail ? [p("Close with </b>.")] : []),
      ]);
      for (const tableMode of modes) {
        const explicit =
          "| Opening <b> tag | Meaning |\n| --- | --- |\n| Alpha | First |\n| Beta | Second |" +
          (tail ? "\n" + tail : "");
        compareMode(source, explicit, tableMode);
      }
    },
  );
  it.each(["Result: ||hidden||", "Use `a|b`"])("recognizes a second header after %s", (between) => {
    const source = [table, between, table, "Tail"].join("\n");
    expect(rich(source).blocks).toMatchObject([
      rowsOf("|", "|"),
      { type: "paragraph" },
      rowsOf("|", "|"),
      p("Tail"),
    ]);
  });
  it("does not promote a non-interrupting ordered marker into a table owner", () => {
    const source = "Intro\n10. A|B\n    ---|---\n    1|2\n    Tail";
    const text = "Intro\n10. A|B\n---|---\n1|2\nTail";
    for (const tableMode of modes) {
      expect(rich(source, { tableMode }).blocks).toEqual([p(text)]);
      expect(legacy(source, { tableMode })).toBe(text);
    }
  });
  it("preserves a one-separator row between empty cells on separate lines", () => {
    const head = "A|B|C\n---|---|---\n0|0|0";
    const tail = "North ||Open\n1|2\nSouth|| West\nTail";
    checkTable(
      head + "\n" + tail,
      head + "\n\n" + tail,
      rowsOf("A|B|C", "0|0|0"),
      p(["North ", spoiler("Open\n1|2\nSouth"), " West\nTail"]),
    );
    const source = head + "\n|North ||Open|\n1|2\n|South|| West|\nTail";
    expect(rich(source).blocks).toMatchObject([
      rowsOf("||", "0|0|0", "North||Open", "1|2|", "South||West"),
      p("Tail"),
    ]);
    const explicit =
      "A|B|C\n---|---|---\n0|0|0\n| North | | Open |\n| 1 | 2 | |\n| South | | West |\n\nTail";
    compareModes(source, explicit);
  });
  it.each([false, true])("preserves list-marker padding around a table (tail: %s)", (tail) => {
    const source = "-    A|B\n      ---|---\n      1|2" + (tail ? "\n      Tail" : "");
    expect(rich(source).blocks).toMatchObject([
      list(itemBlocks(sampleTable, ...(tail ? [p("Tail")] : []))),
    ]);
    const explicit =
      "-    | A | B |\n      | --- | --- |\n      | 1 | 2 |" + (tail ? "\n\n      Tail" : "");
    compareModes(source, explicit);
  });
  it.each([
    [
      "**1.** First\nSee [how to run\n`cat logs | sort | uniq`\nin production](https://example.test).",
      [
        " First\nSee ",
        url(["how to run\n", code("cat logs | sort | uniq"), "\nin production"]),
        ".",
      ],
    ],
    [
      "**1.** First\nRead [A ||B](https://example.test)\nC|| for details.",
      [" First\nRead ", url(["A ", spoiler("B")]), spoiler("\nC"), " for details."],
    ],
  ] satisfies [string, RichText[]][])(
    "keeps nested link formatting in table prose: %s",
    (tail, expected) => {
      const rows = "A|B\n---|---\n1|2";
      const source = rows + "\n" + tail;
      expect(rich(source).blocks).toMatchObject([sampleTable, p([bold("1."), ...expected])]);
      compareModes(source, rows + "\n\n" + tail);
    },
  );
  it("stops a literal code tag in a cell from owning the next paragraph", () => {
    const source = "A|B\n---|---\n| <code> | Example |\nUse <b>A | B</b>.";
    checkTable(
      source,
      "A|B\n---|---\n| <code> | Example |\n\nUse <b>A | B</b>.",
      rowsOf("A|B", "<code>|Example"),
      p(["Use ", bold("A | B"), "."]),
    );
  });
  it("preserves an ordered list after the table tail", () => {
    const source = "A|B\n---|---\n1|2\nTail\n10. First\n11. Second\n    continued";
    checkTable(
      source,
      source.replace("\nTail\n", "\n\nTail\n\n"),
      sampleTable,
      p("Tail"),
      list(step(10, "First"), step(11, "Second\ncontinued")),
    );
  });
  it("ignores nested code pipes on both opening and interior link lines", () => {
    const source =
      "A|B\n---|---\n1|2\n**1.** First\nSee [compare `a | b`\nwith `a | b | c`\nin production](https://example.test).";
    checkTable(
      source,
      source.replace("\n**1.", "\n\n**1."),
      sampleTable,
      p([
        bold("1."),
        " First\nSee ",
        url(["compare ", code("a | b"), "\nwith ", code("a | b | c"), "\nin production"]),
        ".",
      ]),
    );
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
      checkTable(source, rows + "\n\n" + tail, grid(["Token", "Meaning"], ["Open", tag]), {
        type: "paragraph",
        text: expect.arrayContaining([bold("1."), { type, text }]),
      });
    }
  });
  it("keeps a complete table between backticks at opposite row edges", () => {
    const source = "A|B\n---|---\n1|2\n|`open|2|\n|3|4|\n|5|close`|";
    expect(rich(source).blocks).toMatchObject([rowsOf("A|B", "1|2", "`open|2", "3|4", "5|close`")]);
    const framed = "A|B\n---|---\n1|2\n| `open | 2 |\n| 3 | 4 |\n| 5 | close` |";
    compareModes(source, framed);
  });
  it("does not carry HTML from an introductory paragraph through a table", () => {
    const source =
      "For bold, open with <b>.\nName|Count\n---|---\nApples|3\nPears|4\nClose with </b>.";
    expect(rich(source).blocks).toMatchObject([
      p("For bold, open with <b>."),
      rowsOf("Name|Count", "Apples|3", "Pears|4"),
      p("Close with </b>."),
    ]);
    compareModes(source, source.replace("\nClose", "\n\nClose"));
  });
  it("ignores a pipe in code before a multiline HTML span after a table", () => {
    const source = "A|B\n---|---\n1|2\nUse `x | y`, then <b>A | B\nC</b>.";
    checkTable(
      source,
      source.replace("\nUse", "\n\nUse"),
      sampleTable,
      p(["Use ", code("x | y"), ", then ", bold("A | B\nC"), "."]),
    );
  });
  it.each(["\n", "\n\n"])(
    "keeps an ordered item's quote intact after a table with gap %j",
    (gap) => {
      const source =
        "A|B\n---|---\n1|2" + gap + "10. <blockquote>First\nSecond</blockquote>\n11. Next";
      expect(rich(source).blocks).toMatchObject([
        sampleTable,
        list(ordered(10, quote(p("First\nSecond"))), step(11, "Next")),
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
      expect(rich(source).blocks).toEqual([
        quotedFirst ? quote(p(intro)) : p(intro),
        list(bullet("First")),
        p(bold("Section 2")),
        list(bullet("Next")),
        quotedFirst ? p(tail) : quote(p(tail)),
      ]);
    },
  );
  it("retains legacy list spacing with CR-only lines", () => {
    expect(legacy("- Bullet\r2. Next")).toBe("• Bullet\n\n2. Next");
    expect(legacy("• Bullet\r2. Next")).toBe("• Bullet\n2. Next");
  });
  it.each(["", "\nTail"])(
    "keeps a compact empty cell after a leading-pipe row before %j",
    (tail) => {
      const source = "A|B|C\n---|---|---\n| North ||Open\nSouth|| West" + tail;
      expect(rich(source).blocks).toMatchObject([
        rowsOf("A|B|C", "North||Open", "South||West"),
        ...(tail ? [p("Tail")] : []),
      ]);
      const explicit =
        "A|B|C\n---|---|---\n| North | | Open |\n| South | | West |" + (tail ? "\n\nTail" : "");
      compareModes(source, explicit);
    },
  );
  it.each([
    ["<pre>\n\n> prompt\n\n- example\nwrapped\n\n</pre>", "\n\nprompt\n\n• example\nwrapped\n\n"],
    ["<pre>\n\n- example\nwrapped\n\n> quoted\n\n</pre>", "\n\n• example\nwrapped\n\nquoted\n\n"],
    ["<pre>\n\n> - example\n> wrapped\n\n</pre>", "\n\n• example\nwrapped\n\n"],
  ] as const)("preserves preformatted list spacing across quote boundaries: %s", (source, text) => {
    expect(rich(source).blocks).toEqual([{ type: "pre", text }]);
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
      expect(rich(source).blocks).toMatchObject([
        list({
          ...(marker === "10. " ? { value: 10 } : {}),
          blocks: [p("Parent"), sampleTable, p("Tail")],
        }),
        ...(marker === "10. " ? [p("• Note")] : [section, list(bullet("Next"))]),
      ]);
      for (const tableMode of modes) {
        expect(rich(source, { tableMode })).toEqual(rich(explicit, { tableMode }));
      }
    },
  );
  it.each([
    [
      "**1.** First\nUse <b>x | y</b>, then `a | b\nc` here.",
      [bold("1."), " First\nUse ", bold("x | y"), ", then ", code("a | b c"), " here."],
    ],
    [
      "Use <b>x | y</b>, then <code>a | b</code>.",
      ["Use ", bold("x | y"), ", then ", code("a | b"), "."],
    ],
    [
      "**1.** First\nResult: ||Build\ncompare A | B before publishing\nand check the logs||.",
      [
        bold("1."),
        " First\nResult: ",
        spoiler("Build\ncompare A | B before publishing\nand check the logs"),
        ".",
      ],
    ],
  ] satisfies [string, RichText[]][])(
    "keeps mixed formatting together after the final table row: %s",
    (tail, expected) => {
      const source = table + "\n" + tail;
      expect(rich(source).blocks).toMatchObject([sampleTable, p(expected)]);
      const explicit = table + "\n\n" + tail;
      compareModes(source, explicit);
    },
  );

  it.each([
    ["> - ~~first\n> second~~\n> Outside", "first\nsecond", [p("Outside")]],
    [
      "> - ~~Build\n> status~~\n> **Section**\n> - Next",
      "Build\nstatus",
      [section, list(bullet("Next"))],
    ],
  ] as const)("preserves strikethrough across quoted list lines: %s", (source, text, tail) => {
    expect(rich(source).blocks).toEqual([
      quote(list(itemBlocks(p({ type: "strikethrough", text }))), ...tail),
    ]);
  });
  it.each([
    [
      "A|B\n---|---\n1|2\n**1.** First\nUse `a | b\nc`, then `x | y`.",
      [", then ", code("x | y"), "."],
    ],
    ["A|B\n---|---\n1|2\n**1.** First\nUse `a | b\nc`, then \\|.", [", then |."]],
  ] satisfies [string, RichText[]][])(
    "keeps a protected pipe after multiline code: %s",
    (source, tail) => {
      checkTable(
        source,
        source.replace("1|2\n", "1|2\n\n"),
        sampleTable,
        p([bold("1."), " First\nUse ", code("a | b c"), ...tail]),
      );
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
