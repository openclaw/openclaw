import { describe, expect, it, vi } from "vitest";
import { formatGoogleChatTextChunks } from "./format.js";

const formatGoogleChatText = (text: string) => formatGoogleChatTextChunks(text).join("");

const DIALECT_FIXTURES = [
  { name: "bold", input: "**bold**", before: "**bold**", after: "*bold*" },
  {
    name: "raw mention stripping",
    input: "Hello <users/123456789>",
    before: "Hello",
    after: "Hello",
  },
  {
    name: "escaped literal markup",
    input: "\\*literal\\* and \\_plain\\_",
    before: "\\*literal\\* and \\_plain\\_",
    after: "＊literal＊ and ＿plain＿",
  },
] as const;

describe("formatGoogleChatText", () => {
  it("preserves nested quotes when the heading falls back to bold", () => {
    const text = formatGoogleChatText("> **Hello __bold__**\n>\n> > inner\n\n## Title");
    expect(text.split("\n")).toContain("> > inner");
    expect(text).toContain("*Title*");
  });

  it("renders two fences when language labels are omitted and a heading becomes bold", () => {
    const source = "- ```ts\n  first\n  ```\n  ```js\n  second\n  ```\n\n## Title";
    expect(formatGoogleChatText(source)).toBe("* ```\nfirst\n```\n```\nsecond\n```\n*Title*");
  });

  it.each(DIALECT_FIXTURES)("$name: $before -> $after", ({ input, after }) => {
    expect(formatGoogleChatText(input)).toBe(after);
  });

  it("keeps sanitizer safety while accepting model-authored HTML", () => {
    expect(formatGoogleChatText("<script>alert(1)</script> <b>safe</b>")).toBe("alert(1) *safe*");
    expect(
      formatGoogleChatText('<tool_call>{"target":"<users/1>","token":"secret"}</tool_call>'),
    ).toBe("");
  });

  it("does not reinterpret a literal bullet as a Google Chat list", () => {
    expect(formatGoogleChatText("• literal bullet")).toBe("• literal bullet");
    expect(formatGoogleChatText("\\* not a list")).toBe("＊ not a list");
    expect(formatGoogleChatText("\\- not a list")).toBe("－ not a list");
    expect(formatGoogleChatText("snake_case and 2 * 3")).toBe("snake_case and 2 * 3");
    expect(formatGoogleChatText("\\`one\\` and \\`two\\`")).toBe("｀one｀ and ｀two｀");
  });

  it.each([
    {
      name: "between bullets",
      input: "- Install:\n\n  ```bash\n  npm i\n  ```\n- Restart",
      expected: "* Install:\n\n```\nnpm i\n```\n* Restart",
    },
    {
      name: "before a nested bullet",
      input: "- Install:\n  ```\n  npm i\n  ```\n  - Check",
      expected: "* Install:\n```\nnpm i\n```\n    * Check",
    },
    {
      name: "between numbered steps",
      input: "1. Install:\n   ```\n   npm i\n   ```\n2. Restart",
      expected: "1. Install:\n```\nnpm i\n```\n2. Restart",
    },
    {
      name: "inside a quoted list",
      input: "> - Install:\n>   ```\n>   npm i\n>   ```\n> - Restart",
      expected: "> * Install:\n> ```\n> npm i\n> ```\n> * Restart",
    },
    {
      name: "in a quote that ends before the next bullet",
      input: "- Install:\n  > ```\n  > npm i\n  > ```\n- Restart",
      expected: "* Install:\n> ```\n> npm i\n> ```\n* Restart",
    },
    {
      name: "in a quoted list that ends before more text",
      input: "> - Install:\n>   ```\n>   npm i\n>   ```\n\nDone",
      expected: "> * Install:\n> ```\n> npm i\n> ```\nDone",
    },
    {
      name: "in a quote before an unquoted code block",
      input: "- Run:\n  > ```\n  > echo quoted\n  > ```\n\n  ```\n  echo outside\n  ```\n- Done",
      expected: "* Run:\n\n> ```\n> echo quoted\n> ```\n```\necho outside\n```\n* Done",
    },
    {
      name: "with a trailing blank line in a quote before an unquoted code block",
      input:
        "- Run:\n  > ```\n  > echo quoted\n  >\n  > ```\n\n  ```\n  echo outside\n  ```\n- Done",
      expected: "* Run:\n\n> ```\n> echo quoted\n> \n> ```\n```\necho outside\n```\n* Done",
    },
    {
      name: "in a quote before an unquoted code block that starts with blank lines",
      input:
        "- Run:\n  > ```\n  > echo quoted\n  > ```\n\n  ```\n\n\n  echo outside\n  ```\n- Done",
      expected: "* Run:\n\n> ```\n> echo quoted\n> ```\n```\n\n\necho outside\n```\n* Done",
    },
  ])("closes a list code block $name", ({ input, expected }) => {
    expect(formatGoogleChatText(input)).toBe(expected);
  });

  it("keeps a code block that ends a quote in one piece", () => {
    expect(formatGoogleChatText("> Run:\n> ```\n> npm i\n> ```\n\nDone")).toBe(
      "> Run:\n> \n> ```\n> npm i\n> ```\nDone",
    );
  });

  it.each([
    {
      name: "when the block is empty",
      input: "> ```\n> ```\n\nDone",
      expected: "> ```\n> \n> ```\nDone",
    },
    {
      name: "after an earlier quote",
      input: "> First\n\nThen\n\n> ```\n> npm i\n> ```\n> Last",
      expected: "> First\n\nThen\n\n> ```\n> npm i\n> ```\n> Last",
    },
    {
      name: "after an unquoted code block",
      input: "- Run:\n  ```\n  echo outside\n  ```\n  > ```\n  > echo quoted\n  > ```\n  > Last",
      expected: "* Run:\n```\necho outside\n```\n> ```\n> echo quoted\n> ```\n> Last",
    },
    {
      name: "inside another quote",
      input: "> Outer\n>\n> > ```\n> > npm i\n> > ```\n>\n> Last",
      expected: "> Outer\n> \n> > ```\n> > npm i\n> > ```\n> Last",
    },
  ])("keeps quoted code at its depth $name", ({ input, expected }) => {
    expect(formatGoogleChatText(input)).toBe(expected);
  });

  it("keeps dense bullet-list formatting work bounded", () => {
    const input = Array.from({ length: 1_000 }, (_, index) => `- row ${index}`).join("\n");
    const expected = input.replace(/^- /gmu, "* ");
    const sliceSpy = vi.spyOn(String.prototype, "slice");
    let fullMessagePrefixSlices = 0;
    try {
      expect(formatGoogleChatText(input)).toBe(expected);
      fullMessagePrefixSlices = sliceSpy.mock.calls.reduce((count, [start, end], index) => {
        const source = sliceSpy.mock.contexts[index];
        return String(source).length === input.length && start === 0 && end !== undefined
          ? count + 1
          : count;
      }, 0);
    } finally {
      sliceSpy.mockRestore();
    }

    expect(fullMessagePrefixSlices).toBeLessThan(50);
  });

  it("neutralizes nested markup inside native link labels", () => {
    expect(formatGoogleChatText("[x > y](https://example.com)")).toBe(
      "<https://example.com|x ＞ y>",
    );
    expect(
      formatGoogleChatText("[&#60;https://evil.example&#124;caption&#62;](https://outer.example)"),
    ).toBe("<https://outer.example|＜https://evil.example｜caption＞>");
  });

  it("keeps entity-decoded mention syntax non-active", () => {
    expect(formatGoogleChatText("&#60;users/all&#62;")).toBe("＜users/all＞");
    expect(formatGoogleChatText("&#60;customEmojis/123&#62;")).toBe("＜customEmojis/123＞");
  });

  it("neutralizes target-only delimiter pairs left plain by CommonMark", () => {
    expect(formatGoogleChatText("~approximate~ and snake_case_more")).toBe(
      "～approximate～ and snake＿case＿more",
    );
    expect(formatGoogleChatText("&#126;entity&#126;")).toBe("～entity～");
    expect(formatGoogleChatText("~approximate and ~~gone~~")).toBe("～approximate and ~gone~");
  });

  it("preserves linkified URLs containing delimiter characters", () => {
    expect(formatGoogleChatText("https://example.com/a_b_c")).toBe("https://example.com/a_b_c");
  });

  it("counts rendered markers toward the character limit", () => {
    expect(formatGoogleChatTextChunks("**étés**", 5)).toEqual(["*été*", "*s*"]);
  });

  it("splits at the UTF-8 byte ceiling even when more characters would fit", () => {
    const full = "界".repeat(10_666) + "é";
    expect(formatGoogleChatTextChunks(full + "a", 20_000)).toEqual([full, "a"]);
  });

  it("counts terminal link text when chunking a crossed label", () => {
    const chunks = formatGoogleChatTextChunks(
      "**a**[**b** c](https://example.com) trailing text",
      40,
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 40)).toBe(true);
    expect(chunks.join(" ").match(/https:\/\/example\.com/g)).toHaveLength(1);
  });

  it("falls back to visually equivalent plain text for unsupported code delimiters", () => {
    expect(formatGoogleChatText("``a ` b``")).toBe("a ｀ b");
    expect(formatGoogleChatText("````\nbefore\n```\nafter\n````")).toBe("before\n｀｀｀\nafter\n");
  });

  it.each(["\uE001 Check", "\uE002 Check", "\uE003 Check", "\uE003Check"])(
    "keeps a bullet that starts with a private-use character: %j",
    (text) => {
      expect(formatGoogleChatText(`- ${text}`)).toBe(`* ${text}`);
    },
  );

  it("does not collide with private-use characters in authored text", () => {
    const everyCharacter = Array.from({ length: 0x1900 }, (_, index) =>
      String.fromCharCode(0xe000 + index),
    );
    const firstMarkers = [
      "\uE000\uEC80",
      "\uE000\uEC81",
      "\uE000\uEC82",
      "\uE000\uEC83",
      "\uE000\uEC84",
    ];
    const privateUse = [...everyCharacter, ...firstMarkers].join("");
    expect(formatGoogleChatText(`${privateUse}\n- item`)).toBe(`${privateUse}\n\n* item`);
  });
});

describe("Google Chat semantic whitespace", () => {
  it.each([
    {
      name: "fenced block after a full default-limit paragraph",
      prefix: "A".repeat(32_000) + "\n\n",
      expected: ["A".repeat(32_000), "\n\n```\n \n```"],
    },
  ])("preserves semantic whitespace: $name", ({ prefix, expected }) => {
    const chunks = formatGoogleChatTextChunks(prefix + "```\n \n```");
    expect(chunks).toEqual(expected);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 32_000)).toBe(true);
  });
});
