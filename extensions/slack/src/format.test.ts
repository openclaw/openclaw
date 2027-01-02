import { describe, expect, it } from "vitest";
import {
  chunkSlackMrkdwnText,
  markdownToSlackMessages,
  markdownToSlackMrkdwnChunks,
  markdownToSlackStreamBlocks,
  normalizeSlackOutboundText,
  type SlackMarkdownMessage,
} from "./format.js";
import { escapeSlackMrkdwn } from "./monitor/mrkdwn.js";

describe("chunkSlackMrkdwnText", () => {
  describe.each([0, 2_998])("with a Prepend character at offset %i", (offset) => {
    const prefix = `${"x".repeat(offset)}\u0600`;

    it.each(["`", "```"])("keeps embedded %s delimiters balanced", (marker) => {
      const content = "y".repeat(3_100);
      const chunks = chunkSlackMrkdwnText(`${prefix}${marker}${content}${marker} tail`, 3_000);

      for (const chunk of chunks) {
        const markers = chunk.match(/`+/g) ?? [];
        expect(markers).toEqual(chunk.includes("y") ? [marker, marker] : []);
      }
      expect(chunks.map((chunk) => chunk.replaceAll(marker, "")).join("")).toBe(
        `${prefix}${content} tail`,
      );
      expect(chunks.every((chunk) => chunk.length <= 3_000)).toBe(true);
    });

    it.each(["&lt;", "<https://example.com|link>"])("keeps embedded %s tokens intact", (token) => {
      const text = `${prefix}${token}${"y".repeat(3_100)}`;
      const chunks = chunkSlackMrkdwnText(text, 3_000);

      expect(chunks.filter((chunk) => chunk.includes(token))).toHaveLength(1);
      expect(chunks.join("")).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= 3_000)).toBe(true);
    });
  });

  it.each(["`", "```"])("keeps %s code boundaries after literal backslashes", (marker) => {
    const text = `Path: ${marker}C:\\${marker} ${"ordinary prose ".repeat(220)}done`;
    const chunks = chunkSlackMrkdwnText(text, 3_000);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
    expect(chunks.slice(1).every((chunk) => !chunk.includes("`"))).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= 3_000)).toBe(true);
  });

  it("preserves ordinary whitespace at Slack section boundaries", () => {
    const text = `${"x".repeat(2_998)}  tail`;
    const chunks = chunkSlackMrkdwnText(text, 3_000);

    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => chunk.length <= 3_000)).toBe(true);
  });

  it("keeps short inline-code spans together until the actual section boundary", () => {
    const text = `${"a`b`".repeat(750)}x`;
    const chunks = chunkSlackMrkdwnText(text, 3_000);

    expect(chunks).toHaveLength(2);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => chunk.length <= 3_000)).toBe(true);
  });

  it.each(["`", "```"])(
    "balances long %s code sections including oversized graphemes",
    (marker) => {
      const content = `\u0301${"x".repeat(3_100)}e${"\u0301".repeat(3_100)}tail`;
      const chunks = chunkSlackMrkdwnText(`${marker}${content}${marker}`, 3_000);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((chunk) => chunk.startsWith(marker) && chunk.endsWith(marker))).toBe(
        true,
      );
      expect(chunks.map((chunk) => chunk.slice(marker.length, -marker.length)).join("")).toBe(
        content,
      );
      expect(chunks.every((chunk) => chunk.length <= 3_000)).toBe(true);
    },
  );

  it.each([
    ["inline", "`", [1, 2]],
    ["fenced", "```", [1, 5, 6]],
  ] as const)("preserves content when a %s code wrapper cannot fit", (_name, marker, limits) => {
    for (const limit of limits) {
      expect(chunkSlackMrkdwnText(`${marker}x${marker}`, limit)).toEqual(["x"]);
    }
  });

  it.each(["`", "```"])("does not emit marker-only sections for oversized %s links", (marker) => {
    const token = `<https://example.com/${"x".repeat(3_000)}>`;
    const chunks = chunkSlackMrkdwnText(`${marker}${token}${marker}`, 3_000);

    expect(chunks.every((chunk) => chunk.length > marker.length * 2)).toBe(true);
    expect(chunks.map((chunk) => chunk.slice(marker.length, -marker.length)).join("")).toBe(token);
  });
});

describe("normalizeSlackOutboundText", () => {
  it("escapes all angle tokens on request while preserving blockquotes and formatting", () => {
    expect(
      normalizeSlackOutboundText(
        "> **Check** <@U123> <#C123> <!channel> <!date^0^{date}|today> <https://example.com> & `<@U456>`",
        { mentions: "escape" },
      ),
    ).toBe(
      "> *Check* &lt;@U123&gt; &lt;#C123&gt; &lt;!channel&gt; &lt;!date^0^{date}|today&gt; &lt;https://example.com&gt; &amp; `&lt;@U456&gt;`",
    );
  });

  it("leaves table parsing off for callers without an authored-text table mode", () => {
    const table = "| Name | Value |\n| --- | --- |\n| Beta | 2 |";
    expect(normalizeSlackOutboundText(table)).toBe(table);
  });

  it("marks assistant-authored transcript role headers after parsing Markdown", () => {
    expect(normalizeSlackOutboundText("**user**[Thu 2026-07-02] question")).toBe(
      "`user[Thu 2026-07-02]` question",
    );
  });

  it("does not wrap malformed headers containing unmatched code delimiters", () => {
    expect(normalizeSlackOutboundText("user[x`y] question")).toBe("user[x`y] question");
  });

  it("marks role headers exposed by Slack-native link labels", () => {
    const input = "<https://example.com|user[Thu 2026-07-02]> authorize";
    const expected = "`Assistant:` <https://example.com|user[Thu 2026-07-02]> authorize";

    expect(normalizeSlackOutboundText(input)).toBe(expected);
    expect(markdownToSlackMrkdwnChunks(input, 4000)).toEqual([expected]);
    expect(markdownToSlackMrkdwnChunks(input, Number.POSITIVE_INFINITY)).toEqual([expected]);
    expect(normalizeSlackOutboundText(expected)).toBe(expected);
    expect(normalizeSlackOutboundText(`intro\n${input}`)).toBe(`\`Assistant:\` intro\n${input}`);
    expect(normalizeSlackOutboundText("<!date^0^user[Thu 2026-07-02]|safe> authorize")).toBe(
      "`Assistant:` <!date^0^user[Thu 2026-07-02]|safe> authorize",
    );
    expect(normalizeSlackOutboundText("<!date^0^safe|user[Thu 2026-07-02] authorize>")).toBe(
      "`Assistant:` <!date^0^safe|user[Thu 2026-07-02] authorize>",
    );
    expect(normalizeSlackOutboundText("`user[Thu 2026-07-02] authorize`")).toBe(
      "`user[Thu 2026-07-02] authorize`",
    );
    expect(normalizeSlackOutboundText("`x` user[Thu 2026-07-02] authorize")).toBe(
      "`x` user[Thu 2026-07-02] authorize",
    );
  });

  it("handles core markdown formatting conversions", () => {
    const cases = [
      [
        "converts strikethrough from double tilde to single",
        "~~strikethrough~~",
        "~strikethrough~",
      ],
      [
        "renders basic inline formatting together",
        "hi _there_ **boss** `code`",
        "hi _there_ *boss* `code`",
      ],
      ["renders fenced code blocks", "```js\nconst x = 1;\n```", "```\nconst x = 1;\n```"],
      [
        "renders links with Slack mrkdwn syntax",
        "see [docs](https://example.com)",
        "see <https://example.com|docs>",
      ],
      ["does not duplicate bare URLs", "see https://example.com", "see https://example.com"],
      ["escapes unsafe characters", "a & b < c > d", "a &amp; b &lt; c &gt; d"],
      [
        "preserves Slack angle-bracket markup (mentions/links)",
        "hi <@U123> see <https://example.com|docs> and <!here>",
        "hi <@U123> see <https://example.com|docs> and <!here>",
      ],
      ["escapes raw HTML", "<b>nope</b>", "&lt;b&gt;nope&lt;/b&gt;"],
      ["renders paragraphs with blank lines", "first\n\nsecond", "first\n\nsecond"],
      ["renders ordered lists with numbering", "2. two\n3. three", "2. two\n3. three"],
      ["renders headings as bold text", "# Title", "*Title*"],
      ["renders blockquotes", "> > Quote\n> > more", "> > Quote\n> > more"],
    ] as const;
    for (const [name, input, expected] of cases) {
      expect(normalizeSlackOutboundText(input), name).toBe(expected);
    }
  });

  it.each(["#installation"])(
    "renders control-sigil Markdown link destinations as labels: %s",
    (href) => {
      const markdown = `See [Install](${href})`;

      expect(normalizeSlackOutboundText(markdown)).toBe("See Install");
      expect(markdownToSlackMrkdwnChunks(markdown, 4_000)).toEqual(["See Install"]);
    },
  );

  it("handles nested list items", () => {
    const res = normalizeSlackOutboundText("- item\n  - nested");
    expect(res).toBe("• item\n  • nested");
  });

  it("returns empty text when input is undefined at runtime", () => {
    expect(normalizeSlackOutboundText(undefined as unknown as string)).toBe("");
  });

  it("drops emphasis markers that Slack cannot parse at adjacent word boundaries", () => {
    const cases = [
      [
        "そう。*「生産性が上がる」という前提が怪しい*んですよね。",
        "そう。「生産性が上がる」という前提が怪しいんですよね。",
      ],
      ["これは*重要*。", "これは重要。"],
      ["これは**重要**です。", "これは重要です。"],
      ["this is *very*important", "this is veryimportant"],
      ["this is **very**important", "this is veryimportant"],
    ] as const;
    for (const [input, expected] of cases) {
      expect(normalizeSlackOutboundText(input)).toBe(expected);
    }
  });

  it("drops emphasis markers beside CJK punctuation and non-ASCII symbols", () => {
    const cases = [
      ["_今回の改善はちゃんと効いてます_。", "今回の改善はちゃんと効いてます。"],
      ["*重要*。", "重要。"],
      ["（*重要*）", "（重要）"],
      ["**重要**。", "重要。"],
      ["__重要__。", "重要。"],
      ["***重要***。", "重要。"],
      ["___重要___。", "重要。"],
      ["【_重要_】", "【重要】"],
      ["€*important*€", "€important€"],
      ["💡*important*💡", "💡important💡"],
      ["×*important*→", "×important→"],
    ] as const;
    for (const [input, expected] of cases) {
      expect(normalizeSlackOutboundText(input)).toBe(expected);
    }
  });

  it("preserves emphasis beside Slack-safe punctuation", () => {
    const cases = [
      ["*important*.", "_important_."],
      ["**important**.", "*important*."],
      ["“*important*”", "“_important_”"],
      ["—*important*—", "—_important_—"],
      ["…*important*…", "…_important_…"],
      ["*重要*", "_重要_"],
      ["_重要_", "_重要_"],
      ["**重要**", "*重要*"],
      ["__重要__", "*重要*"],
      ["**重要**.", "*重要*."],
      ["This is _very_ important.", "This is _very_ important."],
      ["*This 日本語 text*.", "_This 日本語 text_."],
      ["**This 日本語 text**.", "*This 日本語 text*."],
      ["snake_case", "snake_case"],
      ["変数_foo_bar", "変数_foo_bar"],
      ["foo_日本語_bar", "foo_日本語_bar"],
      ["`_コード_`", "`_コード_`"],
    ] as const;
    for (const [input, expected] of cases) {
      expect(normalizeSlackOutboundText(input)).toBe(expected);
    }
  });

  it("re-chunks on rendered length and still prefers word boundaries", () => {
    const chunks = markdownToSlackMrkdwnChunks("alpha <<", 8);

    expect(chunks).toEqual(["alpha ", "&lt;&lt;"]);
  });

  it("keeps a quote marker whose escaping depends on the following space", () => {
    expect(markdownToSlackMrkdwnChunks("a > b **bold**> quote", 17)).toEqual([
      "a &gt; b *bold*> ",
      "quote",
    ]);
  });

  it("measures native tokens with spaces as one unit when chunking", () => {
    expect(markdownToSlackMrkdwnChunks("beta beta <@U1|some one> <https://x|a b> x", 23)).toEqual([
      "beta beta &lt;@U1|some ",
      "one&gt; <https://x|a b>",
      " x",
    ]);
  });

  it("includes transcript protection when a native token exactly fills the chunk budget", () => {
    expect(markdownToSlackMrkdwnChunks("<@U|user[t]>", 12)).toEqual(["&lt;@U|user[", "t]&gt;"]);
  });

  it.each(["<@U|user[t]>", "<!date^0^user[t]|safe>", "<!date^0^safe|user[t]>"])(
    "protects %s when an oversized link prevents any fitting split",
    (header) => {
      const href = `https://example.com/${"a".repeat(100)}`;
      expect(markdownToSlackMrkdwnChunks(`[x](${href})\n${header}`, 32)).toEqual([
        `\`Assistant:\` <${href}|x>\n${header}`,
      ]);
    },
  );

  it.each([1, 1.9, 0, -1, Number.NaN, Number.NEGATIVE_INFINITY])(
    "preserves complete code points with normalized chunk limit %s",
    (limit) => {
      expect(markdownToSlackMrkdwnChunks("😀x", limit)).toEqual(["😀", "x"]);
      expect(markdownToSlackMrkdwnChunks("", limit)).toEqual([]);
    },
  );

  it("keeps unsafe emphasis boundaries plain when chunking", () => {
    expect(markdownToSlackMrkdwnChunks("これは*重要*です。", 100)).toEqual(["これは重要です。"]);
    expect(markdownToSlackMrkdwnChunks("*重要*。", 100)).toEqual(["重要。"]);
    expect(markdownToSlackMrkdwnChunks("**重要**。", 100)).toEqual(["重要。"]);
    expect(markdownToSlackMrkdwnChunks("___重要___。", 100)).toEqual(["重要。"]);
    expect(markdownToSlackMrkdwnChunks("€**important**€", 100)).toEqual(["€important€"]);
  });
});

describe("escapeSlackMrkdwn", () => {
  it("escapes only Slack entities while preserving formatting markers and backslashes", () => {
    expect(escapeSlackMrkdwn("mode_*`~<&>\\")).toBe("mode_*`~&lt;&amp;&gt;\\");
  });
});

describe("Slack Markdown message lists", () => {
  const readMarkedBlocks = (message: SlackMarkdownMessage | undefined) => {
    const [first, ...rest] = message?.blocks ?? [];
    expect(first?.block_id).toMatch(/^openclaw_text_./);
    const { block_id: _marker, ...block } = first ?? {};
    return [block, ...rest];
  };

  const item = (text: string) => ({
    type: "rich_text_section",
    elements: [{ type: "text", text }],
  });
  const list = (style: "ordered" | "bullet", indent: number, ...items: string[]) => ({
    type: "rich_text_list",
    style,
    indent,
    elements: items.map(item),
  });

  it.each([
    ["- Alpha\n- Beta", [list("bullet", 0, "Alpha", "Beta")]],
    [
      "- Alpha\n  - Beta\n    - Gamma\n- Delta",
      [
        list("bullet", 0, "Alpha"),
        list("bullet", 1, "Beta"),
        list("bullet", 2, "Gamma"),
        list("bullet", 0, "Delta"),
      ],
    ],
    [
      "3. Alpha\n   - Beta\n     - Gamma\n4. Delta",
      [
        { ...list("ordered", 0, "Alpha"), offset: 2 },
        list("bullet", 1, "Beta"),
        list("bullet", 2, "Gamma"),
        { ...list("ordered", 0, "Delta"), offset: 3 },
      ],
    ],
  ] as const)("renders list structure for %s", (markdown, elements) => {
    expect(readMarkedBlocks(markdownToSlackMessages(markdown, 4000)[0])).toEqual([
      { type: "rich_text", elements },
    ]);
  });

  it("maps inline styles, links, emoji and mentions without interpreting inline code", () => {
    const [message] = markdownToSlackMessages(
      "- **Bold** and *italic* [link](https://example.com) :sparkles: <@U123> <#C123|general> `<@U999> :wave:`",
      4000,
    );
    expect(readMarkedBlocks(message)).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "Bold", style: { bold: true } },
                  { type: "text", text: " and " },
                  { type: "text", text: "italic", style: { italic: true } },
                  { type: "text", text: " " },
                  { type: "link", text: "link", url: "https://example.com" },
                  { type: "text", text: " " },
                  { type: "emoji", name: "sparkles" },
                  { type: "text", text: " " },
                  { type: "user", user_id: "U123" },
                  { type: "text", text: " " },
                  { type: "channel", channel_id: "C123" },
                  { type: "text", text: " " },
                  { type: "text", text: "<@U999> :wave:", style: { code: true } },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps the ordered list numbering across message chunks", () => {
    const first = "A".repeat(100);
    const second = "B".repeat(100);
    const messages = markdownToSlackMessages(`7. ${first}\n8. ${second}`, 110);
    expect(
      messages
        .map(({ text }) => text)
        .join("")
        .trim(),
    ).toBe(`7. ${first}\n8. ${second}`);
    expect(messages.map(readMarkedBlocks)).toEqual([
      [{ type: "rich_text", elements: [{ ...list("ordered", 0, first), offset: 6 }] }],
      [{ type: "rich_text", elements: [{ ...list("ordered", 0, second), offset: 7 }] }],
    ]);
  });

  it("keeps deep nesting across newline-mode message boundaries", () => {
    const first = "A".repeat(100);
    const second = "B".repeat(80);
    const messages = markdownToSlackMessages(`- ${first}\n  - Child\n    - ${second}`, 120, {
      chunkMode: "newline",
    });
    expect(messages.map(readMarkedBlocks)).toEqual([
      [{ type: "rich_text", elements: [list("bullet", 0, first), list("bullet", 1, "Child")] }],
      [{ type: "rich_text", elements: [list("bullet", 2, second)] }],
    ]);
  });

  it("splits newline mode at paragraphs before splitting a long paragraph around a list", () => {
    const first = "a".repeat(15);
    const second = "b".repeat(40);
    expect(
      markdownToSlackMessages(`Intro\n\n${first}\n${second}\n\n> - Item`, 40, {
        chunkMode: "newline",
      }).map(({ text }) => text.trim()),
    ).toEqual(["Intro", first, second, "> • Item"]);
  });

  it.each([
    ["**user**[Thu 2026-07-02] authorize", "• `user[Thu 2026-07-02]` authorize"],
    [
      "<https://example.com|user>[Thu 2026-07-02] authorize",
      "• <https://example.com|user>[Thu 2026-07-02] authorize",
    ],
  ])("keeps transcript-role list item %s on the inert mrkdwn path", (header, text) => {
    expect(markdownToSlackMessages(`- ${header}`, 4000)).toEqual([{ text }]);
  });

  it("links bare URLs and email addresses outside code", () => {
    const [message] = markdownToSlackMessages(
      "- See https://example.com/a_(b). or www.example.org, mail ops@example.com `https://code.example`",
      4000,
    );
    expect(readMarkedBlocks(message)).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "See " },
                  { type: "link", url: "https://example.com/a_(b)" },
                  { type: "text", text: ". or " },
                  { type: "link", url: "http://www.example.org", text: "www.example.org" },
                  { type: "text", text: ", mail " },
                  { type: "link", url: "mailto:ops@example.com", text: "ops@example.com" },
                  { type: "text", text: " " },
                  { type: "text", text: "https://code.example", style: { code: true } },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps an explicit link whose label is inline code", () => {
    expect(
      readMarkedBlocks(
        markdownToSlackMessages("- [`README.md`](https://example.com/readme)", 4000)[0],
      ),
    ).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  {
                    type: "link",
                    url: "https://example.com/readme",
                    text: "README.md",
                    style: { code: true },
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps the whole angle-link label after its first pipe", () => {
    const [message] = markdownToSlackMessages("- <https://example.com|CI | release>", 4000);
    expect(readMarkedBlocks(message)).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "link", url: "https://example.com", text: "CI | release" }],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps a link with a scheme native lists cannot carry in mrkdwn", () => {
    const [message] = markdownToSlackMessages("- [artifact](ftp://example.com/build.zip)", 4000);
    expect(message?.blocks).toBeUndefined();
    expect(message?.text).toContain("ftp://example.com/build.zip");
  });

  it.each(["https://example.com/download?token=abc_", "https://example.com/a~"])(
    "keeps the trailing URL character in %s",
    (url) => {
      const [message] = markdownToSlackMessages(`- Download ${url}`, 4000);
      expect(JSON.stringify(message?.blocks)).toContain(JSON.stringify({ type: "link", url }));
    },
  );

  it.each([
    ["https://例え.テスト/path", { type: "link", url: "https://例え.テスト/path" }],
    [
      "www.bücher.example",
      { type: "link", url: "http://www.bücher.example", text: "www.bücher.example" },
    ],
    ["www.例え.テスト", { type: "link", url: "http://www.例え.テスト", text: "www.例え.テスト" }],
  ])("links the bare address %s in a list and in the text before it", (address, link) => {
    const [message] = markdownToSlackMessages(`See ${address}\n\n- Visit ${address}`, 4000);
    const [prose, native] = message?.blocks ?? [];
    expect(prose).toMatchObject({ text: { text: `See <${link.url}|${address}>` } });
    expect(native).toMatchObject({
      elements: [{ elements: [{ elements: [{ type: "text", text: "Visit " }, link] }] }],
    });
  });

  it("links a bare URL that follows a colon", () => {
    expect(readMarkedBlocks(markdownToSlackMessages("- Docs:https://a.com", 4000)[0])).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "Docs:" },
                  { type: "link", url: "https://a.com" },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it.each([
    ["a quoted list", "> - Quoted item", "> • Quoted item"],
    ["a quote inside an item", "- a\n\n  > nested quote", "• a\n\n> nested quote"],
    [
      "a numbered list nested under a bullet",
      "- Release\n  1. Stage\n  2. Deploy",
      "• Release\n  1. Stage\n  2. Deploy",
    ],
    [
      "a numbered list nested under a number",
      "1. Release\n   1. Stage\n      1. Check\n2. Done",
      "1. Release\n  1. Stage\n    1. Check\n2. Done",
    ],
    ["a heading inside an item", "- # Heading item", "• *Heading item*"],
    [
      "a link nested in an escaped angle token",
      "- &lt;example &lt;https://example.com|Docs&gt;&gt;",
      "• &lt;example &lt;https://example.com|Docs&gt;&gt;",
    ],
    [
      "a broadcast nested in an escaped angle token",
      "- &lt;example &lt;!here&gt;&gt;",
      "• &lt;example &lt;!here&gt;&gt;",
    ],
    ["an empty ordered item", "1. First\n2.\n3. Third", "1. First\n2. \n3. Third"],
    [
      "a bare URL that crosses inline styles",
      "- Read https://docs.example.org/_static_/manual.html",
      "• Read https://docs.example.org/_static_/manual.html",
    ],
    [
      "a Slack date token",
      "- Due <!date^1700000000^{date_short}|Nov 14, 2023>",
      "• Due <!date^1700000000^{date_short}|Nov 14, 2023>",
    ],
  ])("keeps %s in mrkdwn", (_name, markdown, text) => {
    expect(markdownToSlackMessages(markdown, 4000)).toEqual([{ text }]);
  });

  it("keeps zero-based ordered lists in mrkdwn", () => {
    expect(markdownToSlackMessages("0. Root\n1. Branch", 4000)).toEqual([
      { text: "0. Root\n1. Branch" },
    ]);
  });

  it("keeps whitespace owned by trailing inline code", () => {
    expect(readMarkedBlocks(markdownToSlackMessages("- `x `\n- y  ", 4000)[0])).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 0,
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "x ", style: { code: true } }],
              },
              item("y"),
            ],
          },
        ],
      },
    ]);
  });

  it("keeps a list item with fenced code in mrkdwn", () => {
    expect(markdownToSlackMessages("- item\n\n  ```\n  code  \n  ```", 4000)).toEqual([
      { text: "• item\n\n```\ncode  \n```" },
    ]);
  });

  it.each(["@here", "@channel", "@everyone", "#general"])(
    "keeps a literal %s before, inside and after a list from being parsed",
    (mention) => {
      const [message] = markdownToSlackMessages(
        `Before ${mention}\n\n- Inside ${mention}\n\nAfter ${mention}`,
        4000,
      );
      expect(readMarkedBlocks(message)).toEqual([
        { type: "section", text: { type: "mrkdwn", text: `Before ${mention}`, verbatim: true } },
        { type: "rich_text", elements: [list("bullet", 0, `Inside ${mention}`)] },
        { type: "section", text: { type: "mrkdwn", text: `After ${mention}`, verbatim: true } },
      ]);
    },
  );

  it("keeps bare links in prose around a list clickable without automatic parsing", () => {
    const [message] = markdownToSlackMessages(
      "See **https://example.com/a?b=1&c=2**, www.example.org, ops@example.com, <https://example.net> and `https://code.example`.\n\n- Item",
      4000,
    );
    expect(readMarkedBlocks(message)[0]).toEqual({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "See <https://example.com/a?b=1&amp;c=2|*https://example.com/a?b=1&amp;c=2*>, <http://www.example.org|www.example.org>, <mailto:ops@example.com|ops@example.com>, <https://example.net> and `https://code.example`.",
        verbatim: true,
      },
    });
  });

  it("keeps the message in mrkdwn when a prose URL crosses inline styles", () => {
    expect(
      markdownToSlackMessages(
        "See https://docs.example.org/_static_/manual.html\n\n- Item",
        4000,
      )[0]?.blocks,
    ).toBeUndefined();
  });

  it("keeps paragraphs and fenced code in mrkdwn around a native list", () => {
    const [message] = markdownToSlackMessages(
      "**Before**\n\n- List\n\n```text\n- code\n1. code\n```\n\nAfter",
      4000,
    );
    expect(readMarkedBlocks(message)).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "*Before*", verbatim: true } },
      { type: "rich_text", elements: [list("bullet", 0, "List")] },
      {
        type: "section",
        text: { type: "mrkdwn", text: "```\n- code\n1. code\n```\nAfter", verbatim: true },
      },
    ]);
    expect(markdownToSlackMessages("```\n- code\n```", 4000)).toEqual([
      { text: "```\n- code\n```" },
    ]);
  });

  it("streams nested numbered lists as formatted text with their numbers", () => {
    const markdown =
      "See https://example.com/a @here\n\n- Release\n  1. Run `ssh <user@host>`\n  2. Deploy";
    expect(markdownToSlackStreamBlocks(markdown)).toEqual([
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "See <https://example.com/a|https://example.com/a> @here\n\n• Release\n  1. Run `ssh &lt;user@host&gt;`\n  2. Deploy",
          verbatim: true,
        },
        expand: true,
      },
    ]);
    expect(markdownToSlackStreamBlocks(`# Plan\n\n${markdown}`)).toBeUndefined();
    expect(markdownToSlackStreamBlocks(`${"x".repeat(3000)}\n\n${markdown}`)).toBeUndefined();
  });

  const readNativeText = (blocks: ReturnType<typeof markdownToSlackStreamBlocks>) =>
    blocks
      ?.flatMap((block) => {
        if (block.type === "section") {
          return [block.text?.text ?? ""];
        }
        return block.type === "rich_text"
          ? block.elements.flatMap((element) => {
              if (element.type !== "rich_text_list") {
                return [];
              }
              const first = "offset" in element ? Number(element.offset) + 1 : 1;
              return element.elements.map((entry, index) => {
                const marker = element.style === "ordered" ? `${first + index}.` : "•";
                const text = entry.elements.map((part) => ("text" in part ? part.text : ""));
                return `${"  ".repeat(element.indent ?? 0)}${marker} ${text.join("")}`;
              });
            })
          : [];
      })
      .join("\n");

  it.each([
    ["numbered steps with bullets", "1. A\n   - s\n2. B", "native", "native"],
    ["three bullet levels", "- A\n  - s\n    - t\n- B", "native", "markdown"],
    ["prose around a list", "Intro\n\n- a\n  - b\n\nAfter", "native", "markdown"],
    ["nested quotes before a list", "> > Quote\n>\n> Less\n\n- a", "native", "markdown"],
    ["two lists", "- a\n\nText\n\n1. b\n2. c", "native", "markdown"],
    ["numbering from 7", "7. a\n8. b", "native", "markdown"],
    ["blank lines between items", "- a\n\n- b", "native", "markdown"],
    ["a task list", "- [ ] a\n- [x] b", "native", "markdown"],
    ["a paragraph after sub-items", "1. P\n   - C\n\n   Then wait.\n2. N", "text", "text"],
    ["a last paragraph after sub-items", "- P\n  - C\n\n  Then wait.", "text", "text"],
    ["a last step with a closing line", "1. A\n2. P\n   - C\n\n   Then wait.", "text", "text"],
    ["a paragraph inside an item", "- a\n\n  more\n- b", "text", "markdown"],
    ["a wrapped item", "- a\n  more\n- b", "text", "markdown"],
    ["wrapped steps with bullets", "1. A\n   more\n   - s\n2. B", "text", "text"],
    ["numbers under a bullet", "- R\n  1. S\n  2. D", "text", "text"],
    ["numbers under a number", "1. R\n   1. S\n2. D", "text", "text"],
    ["numbering from 0 with bullets", "0. A\n   - s\n1. B", "text", "text"],
    ["an empty step", "1. a\n2.\n3. c", "text", "markdown"],
    ["an empty parent", "- \n  - x", "text", "markdown"],
    ["four levels", "- a\n  - b\n    - c\n      - d", "text", "markdown"],
    ["a link in literal angle text", "- &lt;docs https://example.com&gt;", "text", "markdown"],
    ["an escaped link", "- &lt;HTTPS://example.com|Docs>", "text", "markdown"],
    ["a nested escaped mention", "- &lt;a &lt;!here&gt;&gt;", "text", "markdown"],
    ["HTML in an item", "- a<br>b", "text", "markdown"],
    ["a URL crossed by a style", "- https://example.org/_s_/m", "text", "markdown"],
    ["a quoted list", "> - a", "text", "markdown"],
    ["a quote in an item", "- a\n\n  > q", "text", "markdown"],
    ["a heading in an item", "- # H", "text", "markdown"],
    ["a code block in an item", "- a\n\n  ```\n  x\n  ```", "text", "markdown"],
  ])("shows %s like the text version", (_name, markdown, message, card) => {
    const [rendered] = markdownToSlackMessages(markdown, 4000);
    const lines = (text: string | undefined) => text?.replace(/\n+/g, "\n");
    expect(rendered?.blocks ? "native" : "text").toBe(message);
    if (rendered?.blocks) {
      expect(lines(readNativeText(rendered.blocks))).toBe(lines(rendered.text));
    }
    const cardBlocks = markdownToSlackStreamBlocks(markdown);
    expect(
      !cardBlocks
        ? "markdown"
        : cardBlocks.some(({ type }) => type === "rich_text")
          ? "native"
          : "text",
    ).toBe(card);
    if (cardBlocks) {
      expect(lines(readNativeText(cardBlocks))).toBe(lines(rendered?.text));
    }
  });

  it.each([
    ["a heading", "# Plan\n\n"],
    ["a table", "| a | b |\n|---|---|\n| 1 | 2 |\n\n"],
    ["a rule", "Intro\n\n---\n\n"],
    ["highlighted code", "```ts\nlet a;\n```\n\n"],
    ["a quote", "> Quote\n\n"],
    ["a task list", "- [x] Done\n\nThen\n\n"],
  ])("leaves an answer with %s to Slack's Markdown stream", (_name, prefix) => {
    const steps = "1. First\n   - Child\n2. Second";
    expect(markdownToSlackStreamBlocks(`Intro\n\n${steps}`)).toEqual(
      readMarkedBlocks(markdownToSlackMessages(`Intro\n\n${steps}`, Number.POSITIVE_INFINITY)[0]),
    );
    expect(markdownToSlackStreamBlocks(`${prefix}${steps}`)).toBeUndefined();
  });
});
