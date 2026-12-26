import { createDeepSeekTextFilter } from "@openclaw/ai/transports";
import { describe, expect, it } from "vitest";
import { findMarkdownCodeRegions } from "../../packages/markdown-core/src/reasoning-tags.js";

function filteredText(chunks: readonly string[]) {
  const filter = createDeepSeekTextFilter(findMarkdownCodeRegions);
  return [...chunks.flatMap((chunk) => filter.push(chunk)), ...filter.flush()].join("");
}

describe("createDeepSeekTextFilter", () => {
  it.each([
    {
      name: "tool_use_error in visible text",
      chunks: [
        "before <｜DSML｜tool_use_error><tool_name>write</tool_name></｜DSML｜tool_use_error> after",
      ],
      expected: "before  after",
    },
    {
      name: "doubled full-width streamed error",
      chunks: Array.from(
        "before <｜｜DSML｜｜tool_use_error>hidden</｜｜DSML｜｜tool_use_error> after",
      ),
      expected: "before  after",
    },
    {
      name: "foreign close stays inside the filtered block",
      chunks: Array.from(
        "before <｜DSML｜tool_use_error>hidden</|DSML|tool_use_error>still hidden</｜DSML｜tool_use_error> after",
      ),
      expected: "before  after",
    },
    {
      name: "doubled open ignores a single close",
      chunks: Array.from(
        "before <｜｜DSML｜｜tool_use_error>hidden</｜DSML｜tool_use_error>still hidden</｜｜DSML｜｜tool_use_error> after",
      ),
      expected: "before  after",
    },
    {
      name: "split open token",
      chunks: ["before ", "<｜DS", "ML｜tool_calls>body</｜DSML｜tool_calls>", " after"],
      expected: "before  after",
    },
    {
      name: "singular tool_call close",
      chunks: ["<|DSML|tool_call>read</|DSML|tool_call> visible"],
      expected: " visible",
    },
    {
      name: "singular open plural close",
      chunks: ["<|DS", "ML|tool_call>read\n", "</|DSML|tool_calls>"],
      expected: "",
    },
    {
      name: "unterminated block",
      chunks: ["visible <｜DSML｜tool_calls>partial body, no close"],
      expected: "visible ",
    },
    {
      name: "multiple blocks",
      chunks: [
        "a<｜DSML｜tool_use_error>x</｜DSML｜tool_use_error>b<｜DSML｜function_calls>y</｜DSML｜function_calls>c",
      ],
      expected: "abc",
    },
    {
      name: "bare invoke block",
      chunks: [
        'Hallo <|DSML|invoke name="exec"><|DSML|parameter name="command">ls</|DSML|parameter></|DSML|invoke> einde',
      ],
      expected: "Hallo  einde",
    },
    {
      name: "streamed bare invoke block with spaced full-width marker",
      chunks: Array.from(
        'Hallo <｜｜DSML｜｜ invoke name="exec"><｜｜DSML｜｜ parameter name="command">ls</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke> einde',
      ),
      expected: "Hallo  einde",
    },
    {
      name: "orphan closing tag",
      chunks: ["Hallo </|DSML|parameter> einde"],
      expected: "Hallo  einde",
    },
    {
      name: "bare invoke after a closed code span",
      chunks: Array.from('Run `ls` <|DSML|invoke name="exec">ls</|DSML|invoke> now'),
      expected: "Run `ls`  now",
    },
    {
      name: "matching close with trailing whitespace",
      chunks: ['Before <|DSML|invoke name="echo">42</|DSML|invoke > after'],
      expected: "Before  after",
    },
    {
      name: "opener split after a quoted attribute containing <",
      chunks: ['Before <|DSML|invoke name="echo" label="a < b', '">42</|DSML|invoke> after'],
      expected: "Before  after",
    },
    {
      name: "block after an escaped backtick",
      chunks: ["Note \\`<|DSML|tool_use_error>x</|DSML|tool_use_error> after"],
      expected: "Note \\` after",
    },
    {
      name: "long opener split before its closing quote",
      chunks: [
        `Before <|DSML|invoke name="echo" label="${"a".repeat(1024)}`,
        '">42</|DSML|invoke> after',
      ],
      expected: "Before  after",
    },
    {
      name: "close quoted inside a nested tag attribute",
      chunks: [
        'Before <|DSML|invoke name="echo"><|DSML|parameter name="x" label="</|DSML|invoke>">42</|DSML|parameter></|DSML|invoke> after',
      ],
      expected: "Before  after",
    },
    {
      name: "orphan close indented after a hidden block",
      chunks: ["<|DSML|tool_use_error>x</|DSML|tool_use_error>    </|DSML|parameter> after"],
      expected: "     after",
    },
    {
      name: "closing tag cut at stream end",
      chunks: ["Your laundry is folded.</｜｜DSM", "L｜｜ param"],
      expected: "Your laundry is folded.",
    },
  ])("drops DSML: $name", ({ chunks, expected }) => {
    const text = filteredText(chunks);
    expect(text).toBe(expected);
  });

  it("holds a partial open token until it can classify it", () => {
    const filter = createDeepSeekTextFilter(findMarkdownCodeRegions);
    const mid = filter.push("safe text<｜DSM");
    expect(mid.join("")).toBe("safe text");

    const all = [
      ...mid,
      ...filter.push("L｜tool_calls>body</｜DSML｜tool_calls> done"),
      ...filter.flush(),
    ];
    expect(all.join("")).toBe("safe text done");
  });

  it.each([
    "F# uses <| to pass an argument backward.",
    "Haskell's <|> is the alternative operator.",
    "DeepSeek writes <|DSML| before tool names.",
    "If <|DSML| appears and a > b, say so.",
    "Type </| then Enter, and a < b.",
    "The marker <|DSML| calls for a wrapper.",
    "Use `<|DSML|invoke>` to start an invocation.",
    "```\n```literal\n</|DSML|parameter>\n```",
    "```xml\n<|DSML|inv",
    'Example:\n\n```xml\n<|DSML|invoke name="exec"><|DSML|parameter name="command">ls</|DSML|parameter></|DSML|invoke>\n```\n\nDone.',
  ])("keeps prose that is not a DSML tag: %s", (prose) => {
    expect(filteredText([prose])).toBe(prose);
    expect(filteredText(Array.from(prose))).toBe(prose);
  });

  it("stops holding a paragraph after an unmatched backtick once the code decision is overdue", () => {
    const filter = createDeepSeekTextFilter(findMarkdownCodeRegions);
    const paragraph = "word ".repeat(1_000);
    const streamed = [
      ...filter.push("Use the ` key. </|DSML|parameter>"),
      ...Array.from(paragraph.matchAll(/.{1,4}/gs), ([chunk]) => filter.push(chunk)).flat(),
    ].join("");

    expect(streamed.length).toBeGreaterThan(paragraph.length - 2_100);
    expect([streamed, ...filter.flush()].join("")).toBe(`Use the \` key. ${paragraph}`);
  });

  it.each([
    "Use `<|DSML|invoke>` to start an invocation.",
    "Your laundry is folded.</|DSML|parameter> Done.",
    "The reply ended at <|DSML|inv",
  ])("without a code lookup, hides only wrapped blocks: %s", (prose) => {
    const block = "<|DSML|tool_calls>hidden</|DSML|tool_calls>";
    for (const chunks of [[block + prose], Array.from(block + prose)]) {
      const filter = createDeepSeekTextFilter();
      expect([...chunks.flatMap((chunk) => filter.push(chunk)), ...filter.flush()].join("")).toBe(
        prose,
      );
    }
  });

  it("emits normal short text immediately", () => {
    const filter = createDeepSeekTextFilter(findMarkdownCodeRegions);
    expect(filter.push("hello")).toEqual(["hello"]);
    expect(filter.flush()).toEqual([]);
  });
});
