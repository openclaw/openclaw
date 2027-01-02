import { describe, expect, it, vi } from "vitest";
import {
  appendTtsBlockSource,
  createTtsDirectiveTextStreamCleaner,
  extractTtsDirectiveFacts,
} from "./directive-facts.js";

const speechCases = [
  "Yes—I understand you clearly now. 🦊",
  "hello world",
  "time: to speak",
  "first line\nsecond line",
].flatMap((speech) => [
  { form: "wrapped", input: `[[tts:${speech}]]`, expected: speech, speech },
  { form: "padded", input: `[[ \tTtS :\n${speech} \t]]`, expected: speech, speech },
  {
    form: "surrounded",
    input: `Go [[tts:${speech}]] and return`,
    expected: `Go ${speech} and return`,
    speech,
  },
]);

it("loads and cleans streamed text without provider discovery", async () => {
  vi.resetModules();
  try {
    // mock-isolation: Streamed directive text must not load provider discovery, even transitively.
    vi.doMock("./provider-registry.js", () => {
      throw new Error("streamed directive text loaded provider discovery");
    });
    const cleaner = (await import("./directive-facts.js")).createTtsDirectiveTextStreamCleaner();
    expect(
      cleaner.push("Visible [[tts:provider=missing voice=example]]text") + cleaner.flush(),
    ).toBe("Visible text");
  } finally {
    vi.doUnmock("./provider-registry.js");
    vi.resetModules();
  }
});

describe("extractTtsDirectiveFacts", () => {
  it.each(speechCases)(
    "preserves generated speech facts ($form): $speech",
    ({ input, expected, speech }) => {
      expect(extractTtsDirectiveFacts(input)).toEqual({
        cleanedText: expected,
        facts: { tagged: true, text: speech },
      });
    },
  );

  it.each([
    ["[[tts:text]]", "", undefined],
    ["say hi [[tts:text]] now", "say hi  now", undefined],
  ] as const)(
    "extracts visible speech without exposing reserved markers: %s",
    (input, cleanedText, text) => {
      expect(extractTtsDirectiveFacts(input)).toEqual({
        cleanedText,
        facts: { tagged: true, ...(text === undefined ? {} : { text }) },
      });
    },
  );
});

describe("createTtsDirectiveTextStreamCleaner", () => {
  it.each(speechCases)(
    "preserves generated speech at every stream cut ($form): $speech",
    ({ input, expected }) => {
      for (let cut = 0; cut <= input.length; cut += 1) {
        const cleaner = createTtsDirectiveTextStreamCleaner();
        const streamed = cleaner.push(input.slice(0, cut)) + cleaner.push(input.slice(cut));
        expect(streamed + cleaner.flush(), `cut ${cut}`).toBe(expected);
      }
    },
  );

  it.each([
    [
      ["Hello [[tts:voice=al", "loy]]world[[/tt", "s]]"],
      ["Hello ", "world", ""],
    ],
    [
      ["Shown [[tts:text]]hid", "den[[/tts:text]] visible"],
      ["Shown ", " visible"],
    ],
  ] as const)("cleans every incremental chunk: %j", (chunks, expected) => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    expect(chunks.map((chunk) => cleaner.push(chunk))).toEqual(expected);
    expect(cleaner.flush()).toBe("");
  });

  it.each([
    [
      "Some [[tts:hello there]] note [[tts]]read this[[/tts]] now",
      "Some hello there note read this now",
    ],
    [
      "Done. [[tts:first line\nsecond line]] more. See [[note",
      "Done. first line\nsecond line more. See [[note",
    ],
    [
      "[[tts:text]]Press the ` key.[[/tts:text]] Visible. [[tts:text]]Audio only.[[/tts:text]]",
      " Visible. ",
    ],
    ["Before \\`literal [[tts:text]]SPEECH_ONLY[[/tts:text]] after", "Before \\`literal  after"],
    [
      "Use \\\\`[[tts:text]]literal[[/tts:text]]` here.",
      "Use \\\\`[[tts:text]]literal[[/tts:text]]` here.",
    ],
    [
      "Example:\n\n    [[tts:text]]hello[[/tts:text]]\n\nDone. [[tts:text]]hidden[[/tts:text]]",
      "Example:\n\n    [[tts:text]]hello[[/tts:text]]\n\nDone. ",
    ],
    [
      "1. Step\n\n    More [[tts:text]]hidden[[/tts:text]]text\n\n>     [[tts:voice=alloy]]",
      "1. Step\n\n    More text\n\n>     [[tts:voice=alloy]]",
    ],
  ])("preserves expected text at every two-chunk cut: %j", (input, expected) => {
    for (let cut = 0; cut <= input.length; cut += 1) {
      const cleaner = createTtsDirectiveTextStreamCleaner();
      const streamed = cleaner.push(input.slice(0, cut)) + cleaner.push(input.slice(cut));
      expect(streamed + cleaner.flush(), `cut ${cut}`).toBe(expected);
    }
  });

  it.each([
    {
      chunks: ["`", "``\ncode\n```\n[[tts:sample]]"],
      expected: "```\ncode\n```\nsample",
    },
    {
      chunks: ["```lang", "```\n[[tts:sample]]"],
      expected: "```lang```\nsample",
    },
  ])("reclassifies streamed backticks before a directive: $chunks", ({ chunks, expected }) => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    expect(chunks.map((chunk) => cleaner.push(chunk)).join("") + cleaner.flush()).toBe(expected);
  });

  it.each([
    ["```\n", "[[tts:literal", " speech]]\n", "```\n"],
    ["Use `", "[[tts:literal", " speech]]", "` here."],
    ["Use `", "`[[tts:literal", " speech]]", "`` here."],
    ["Use ``", "[[tts:literal speech]]`` here."],
    ["~~~\n~~~ [[note]]\n[[tts:Literal speech]]\n~~~"],
    ["~", "~~\n[[tts:literal speech]]\n~", "~~", " example\n[[tts:still literal]]\n~~~"],
    ["~~~", "~\n~~~\n[[tts:still inside the longer fence]]\n~~~~"],
    ["~~~\n~~~ [[tts:voice=alloy]]\n[[tts:Literal speech]]\n~~~"],
  ])("preserves code literals across chunks: %j", (...chunks) => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    expect(chunks.map((chunk) => cleaner.push(chunk)).join("")).toBe(chunks.join(""));
    expect(cleaner.push("\n[[tts:Visible speech]]")).toBe("\nVisible speech");
    expect(cleaner.flush()).toBe("");
  });

  it.each([
    ["[[tts:voice=alloy]]    [[tts:text]]hidden[[/tts:text]] Done.", " Done."],
    ["[[tts:text]]hidden[[/tts:text]]    [[tts:voice=alloy]] Done.", " Done."],
    ["Hi.\n[[tts:text]]hidden[[/tts:text]]\t[[tts:text]]more[[/tts:text]] Done.", "Hi.\n Done."],
    [
      "- Item\n\n    [[tts:voice=alloy]]    Text [[tts:text]]hidden[[/tts:text]]",
      "- Item\n\n    Text ",
    ],
    [
      "[[tts:voice=alloy]]\n\n    [[tts:text]]example[[/tts:text]]",
      "\n\n    [[tts:text]]example[[/tts:text]]",
    ],
  ])("does not mistake the gap between two tags for indented code: %j", (input, expected) => {
    expect(extractTtsDirectiveFacts(input).cleanedText).toBe(expected);
    for (let cut = 0; cut <= input.length; cut += 1) {
      if (/^(?: {4}|\t)/u.test(input.slice(cut))) {
        continue;
      }
      const cleaner = createTtsDirectiveTextStreamCleaner();
      const streamed = cleaner.push(input.slice(0, cut)) + cleaner.push(input.slice(cut));
      expect(streamed + cleaner.flush(), `cut ${cut}`).toBe(expected);
    }
  });

  it("keeps its separator character when the reply already contains it", () => {
    expect(extractTtsDirectiveFacts("[[tts:voice=alloy]]Icon \uE000 here").cleanedText).toBe(
      "Icon \uE000 here",
    );
  });

  it("preserves an indented example that starts its own block", () => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    const example = "    [[tts:text]]hello[[/tts:text]]";
    expect([cleaner.push("Example:"), cleaner.push(example)]).toEqual(["Example:", example]);
    expect(appendTtsBlockSource("Example:", example, cleaner)).toBe(`Example:\n\n${example}`);
  });

  it("recognizes a TTS directive after a code-span delimiter split across chunks", () => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    const chunks = ["``open", "`", "`[[tts:voice]] after"];

    expect(chunks.map((chunk) => cleaner.push(chunk)).join("")).toBe("``open``voice after");
    expect(cleaner.flush()).toBe("");
  });

  it("holds unfinished brackets only while they can become a directive", () => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    expect(cleaner.push("Run [[ -f notes.txt")).toBe("Run [[ -f notes.txt");
    expect(cleaner.hasBufferedDirectiveText()).toBe(false);
    expect(cleaner.push(" or [[")).toBe(" or ");
    expect(cleaner.push(" tts:voice=alloy]] go")).toBe(" go");
    expect(cleaner.flush()).toBe("");
  });

  it.each([
    { chunks: ["Run [[ -f x [[tts:text]]hidden[[/tts:text]] now"], visible: "Run [[ -f x  now" },
    { chunks: ["A [[[tts:te", "xt]]hidden[[/tts:text]] B"], visible: "A [ B" },
    { chunks: ["[[tts:text]]hidden [[ x [[/tts:text]]shown"], visible: "shown" },
    { chunks: ["See [[Home]] and [[", "Guide]]"], visible: "See [[Home]] and [[Guide]]" },
  ])("finds directives after ordinary brackets: $chunks", ({ chunks, visible }) => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    const shown = chunks.map((chunk) => cleaner.push(chunk)).join("");
    expect(shown + cleaner.flush()).toBe(visible);
  });

  it.each([
    { chunks: ["Hi. [[tts:text]]The ", "answer [[/t"], visible: "Hi. The answer [[/t" },
    { chunks: ["[[tts:text]]The answer[[/tts]] goes on"], visible: "The answer goes on" },
    { chunks: ["[[tts:text]]one[[/tts:text]] two [[tts:text]]three"], visible: " two three" },
    { chunks: ["[[tts:text]]hidden[[/tts:text]] shown"], visible: " shown" },
  ])("can keep the words of an unclosed speech block: $chunks", ({ chunks, visible }) => {
    const cleaner = createTtsDirectiveTextStreamCleaner({ keepUnclosedText: true });
    const shown = chunks.map((chunk) => cleaner.push(chunk)).join("");
    expect(shown + cleaner.flush()).toBe(visible);
  });
});
