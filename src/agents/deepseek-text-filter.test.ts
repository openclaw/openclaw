import { createDeepSeekTextFilter } from "@openclaw/ai/transports";
/**
 * Regression coverage for DeepSeek DSML streamed text filtering.
 * Verifies complete, split, full-width, and unterminated DSML markup handling.
 */
import { describe, expect, it } from "vitest";

function filteredText(chunks: readonly string[]) {
  const filter = createDeepSeekTextFilter();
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
      // The reported leak: the recoverer consumed the opening block, and the
      // parameter close tag with its stray space reached visible text.
      name: "orphan closing parameter tag",
      chunks: ["…folded.</｜｜DSML｜｜ parameter>"],
      expected: "…folded.",
    },
    {
      name: "orphan closing parameter tag split across chunks",
      chunks: ["text</｜｜DSM", "L｜｜ parameter>"],
      expected: "text",
    },
    {
      name: "orphan opening parameter tag",
      chunks: [
        'before <｜DSML｜parameter name="command" string="true">value</｜DSML｜parameter> after',
      ],
      expected: "before value after",
    },
    {
      name: "truncated delimiter at stream end",
      chunks: ["visible </｜｜DSML｜｜ param"],
      expected: "visible ",
    },
  ])("drops DSML: $name", ({ chunks, expected }) => {
    const text = filteredText(chunks);
    expect(text).toBe(expected);
  });

  /**
   * A tag-like tail that cannot become a DSML marker is prose, not a delimiter.
   * `<|` is the F# pipeline operator; `</|` and `<|>` are ordinary characters.
   * These survived before the orphan-tag fix and must still survive it.
   */
  it.each([
    {
      name: "ordinary prose ending in a <| operator, one chunk",
      chunks: ["F# uses <| to pass an argument backward."],
      expected: "F# uses <| to pass an argument backward.",
    },
    {
      name: "ordinary prose ending in a <| operator, streamed across the tag",
      chunks: ["F# uses <", "| to pass an argument ", "backward."],
      expected: "F# uses <| to pass an argument backward.",
    },
    {
      name: "ordinary prose with a </| fragment",
      chunks: ["Type </| then Enter to close the shell pipe."],
      expected: "Type </| then Enter to close the shell pipe.",
    },
    {
      name: "ordinary prose with a <|> operator",
      chunks: ["Haskell's <|> is the alternative operator."],
      expected: "Haskell's <|> is the alternative operator.",
    },
    {
      name: "reply ending in a lone < that never completes a tag",
      chunks: ["compare a <"],
      expected: "compare a <",
    },
    {
      name: "reply ending in a lone <| at flush",
      chunks: ["the pipe ends here <|"],
      expected: "the pipe ends here <|",
    },
    {
      name: "full-width prose tail that never becomes a marker",
      chunks: ["the range is <｜ and that is all"],
      expected: "the range is <｜ and that is all",
    },
  ])("keeps prose: $name", ({ chunks, expected }) => {
    const text = filteredText(chunks);
    expect(text).toBe(expected);
  });

  /**
   * A full marker in prose is a delimiter only when a DSML element name follows
   * it. Text that quotes the marker — an answer about the format itself, or a
   * comparison like "a > b" after it — is prose and must reach the reader.
   */
  it.each([
    {
      name: "prose quoting the marker, one chunk",
      chunks: ["DeepSeek writes <|DSML| before tool names."],
      expected: "DeepSeek writes <|DSML| before tool names.",
    },
    {
      name: "prose quoting the marker with a later > in the sentence",
      chunks: ["If <|DSML| appears and a > b, say so."],
      expected: "If <|DSML| appears and a > b, say so.",
    },
    {
      name: "prose quoting the full-width marker",
      chunks: ["the block opens with <｜DSML｜ and closes later"],
      expected: "the block opens with <｜DSML｜ and closes later",
    },
    {
      name: "prose quoting the marker, streamed across it",
      chunks: ["DeepSeek writes <|DS", "ML| before tool names."],
      expected: "DeepSeek writes <|DSML| before tool names.",
    },
  ])("keeps prose: $name", ({ chunks, expected }) => {
    const text = filteredText(chunks);
    expect(text).toBe(expected);
  });

  it("still drops a marker-bearing tail at flush", () => {
    const filter = createDeepSeekTextFilter();
    const mid = filter.push("visible text</｜DSML｜ par");
    expect(mid.join("")).toBe("visible text");
    expect(filter.flush()).toEqual([]);
  });

  it("holds a partial open token until it can classify it", () => {
    const filter = createDeepSeekTextFilter();
    const mid = filter.push("safe text<｜DSM");
    expect(mid.join("")).toBe("safe text");

    const all = [
      ...mid,
      ...filter.push("L｜tool_calls>body</｜DSML｜tool_calls> done"),
      ...filter.flush(),
    ];
    expect(all.join("")).toBe("safe text done");
  });

  it("emits normal short text immediately", () => {
    const filter = createDeepSeekTextFilter();
    expect(filter.push("hello")).toEqual(["hello"]);
    expect(filter.flush()).toEqual([]);
  });
});
