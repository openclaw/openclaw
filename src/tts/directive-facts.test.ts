import { describe, expect, it, vi } from "vitest";
import {
  createTtsDirectiveTextStreamCleaner,
  extractTtsDirectiveFacts,
  stripTtsDirectiveText,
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
    ["[[[tts:text]]spoken words[[/tts:text]]", "["],
    ["Prefix [[[tts:text]]spoken words[[/tts:text]] suffix", "Prefix [ suffix"],
    ["`[[[tts:text]]literal[[/tts:text]]`", "`[[[tts:text]]literal[[/tts:text]]`"],
    ["`[[`[[tts:text]]spoken words[[/tts:text]]", "`[[`"],
    ["Done. [[tts:text]]unclosed spoken words", "Done. "],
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

  it("recognizes a TTS directive after a code-span delimiter split across chunks", () => {
    const cleaner = createTtsDirectiveTextStreamCleaner();
    const chunks = ["``open", "`", "`[[tts:voice]] after"];

    expect(chunks.map((chunk) => cleaner.push(chunk)).join("")).toBe("``open``voice after");
    expect(cleaner.flush()).toBe("");
  });
});

describe("stripTtsDirectiveText", () => {
  it("hides closed, unclosed, and bracket-prefixed speech blocks while preserving code literals", () => {
    expect(stripTtsDirectiveText("[[[tts:text]]spoken words[[/tts:text]]")).toEqual({
      cleanedText: "[",
      hasDirective: true,
      hasHiddenSpeechText: true,
    });
    expect(stripTtsDirectiveText("Done. [[tts:text]]spoken words")).toEqual({
      cleanedText: "Done. ",
      hasDirective: true,
      hasHiddenSpeechText: true,
    });
    expect(stripTtsDirectiveText("[[tts:text]]spoken words")).toEqual({
      cleanedText: "",
      hasDirective: true,
      hasHiddenSpeechText: true,
    });
    expect(stripTtsDirectiveText("Use `[[tts:text]]spoken words` here.")).toEqual({
      cleanedText: "Use `[[tts:text]]spoken words` here.",
      hasDirective: false,
      hasHiddenSpeechText: false,
    });
  });
});
