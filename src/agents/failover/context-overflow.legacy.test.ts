import { describe, expect, it } from "vitest";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
  extractObservedOverflowTokenCount,
  isCompactionFailureError,
} from "../embedded-agent-helpers/context-overflow-observation.js";

function expectMessageMatches(
  matcher: (message: string) => boolean,
  samples: readonly string[],
  expected: boolean,
) {
  for (const sample of samples) {
    expect(matcher(sample), sample).toBe(expected);
  }
}

describe("isCompactionFailureError", () => {
  it.each([
    {
      name: "matches compaction overflow failures",
      samples: [
        'Context overflow: Summarization failed: 400 {"message":"prompt is too long"}',
        "auto-compaction failed due to context overflow",
        "Compaction failed: prompt is too long",
        "Summarization failed: context window exceeded for this request",
      ],
      expected: true,
    },
  ])("$name", ({ samples, expected }) => {
    expectMessageMatches(isCompactionFailureError, samples, expected);
  });
});

describe("extractObservedOverflowTokenCount", () => {
  it("extracts provider-reported prompt token counts", () => {
    expect(
      extractObservedOverflowTokenCount(
        '400 {"type":"error","error":{"message":"prompt is too long: 277403 tokens > 200000 maximum"}}',
      ),
    ).toBe(277403);
    expect(
      extractObservedOverflowTokenCount("Context window exceeded: requested 12000 tokens"),
    ).toBe(12000);
    expect(
      extractObservedOverflowTokenCount(
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 145000 tokens.",
      ),
    ).toBe(145000);
    expect(
      extractObservedOverflowTokenCount(
        "400 The prompt is too long: 203557, model maximum context length: 196607",
      ),
    ).toBe(203557);
    expect(
      extractObservedOverflowTokenCount(
        "Invalid request: Your request exceeded model token limit: 262144 (requested: 291351)",
      ),
    ).toBe(291351);
    expect(
      extractObservedOverflowTokenCount(
        "input length and max_tokens exceed context limit (i.e 156321 + 48384 > 200000)",
      ),
    ).toBe(204705);
    expect(
      extractObservedOverflowTokenCount(
        "input length and `max_tokens` exceed context limit: 176312 + 32000 > 200000",
      ),
    ).toBe(208312);
  });

  it("returns undefined when overflow counts are not present", () => {
    expect(extractObservedOverflowTokenCount("Prompt too large for this model")).toBeUndefined();
    expect(
      extractObservedOverflowTokenCount(
        "The prompt is too long: 203557 characters, model maximum context length: 196607",
      ),
    ).toBeUndefined();
    expect(extractObservedOverflowTokenCount("rate limit exceeded")).toBeUndefined();
  });
});

describe("self-hosted overflow observations", () => {
  it.each<[string, number | undefined, number, number?]>([
    [
      "request (9842 tokens) exceeds the available context size (9259 tokens), try increasing it",
      9842,
      9259,
    ],
    [
      "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (8500 in the messages, 500 in the completion).",
      9000,
      8192,
      8500,
    ],
    [
      "Requested token count exceeds the model's maximum context length of 40960 tokens. You requested a total of 43768 tokens: 11000 tokens from the input messages and 32768 tokens for the completion.",
      undefined,
      40_960,
      11_000,
    ],
    [
      "The input (45000 tokens) is longer than the model's context length (40960 tokens).",
      undefined,
      40_960,
    ],
    [
      "`inputs` tokens + `max_new_tokens` must be <= 40960. Given: 11000 `inputs` tokens and 32768 `max_new_tokens`",
      undefined,
      40_960,
      11_000,
    ],
    [
      "Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input.",
      15857,
      4096,
    ],
    [
      "400 The decoder prompt (length 40000) is longer than the maximum model length of 32768. Make sure that `max_model_len` is no smaller than the number of text tokens.",
      40000,
      32768,
    ],
    [
      "400 The decoder prompt (length 32768) plus the number of requested output tokens (at least 1) is longer than the maximum model length of 32768.",
      32768,
      32768,
    ],
    [
      "400 The engine prompt length 40000 exceeds the max_model_len 32768. Please reduce prompt.",
      40000,
      32768,
    ],
    [
      "The number of tokens to keep from the initial prompt (15857) is greater than the context length (4096).",
      15857,
      4096,
    ],
    [
      '400 {"error":{"type":"exceed_context_size_error","n_prompt_tokens":9842,"n_ctx":9259}}',
      9842,
      9259,
    ],
    ["request (9,842 tokens) exceeds the available context size (9,259 tokens)", 9842, 9259],
  ])("reads overflow counts: %s", (text, tokens, limit, inputTokens) => {
    expect(extractObservedOverflowTokenCount(text)).toBe(tokens);
    expect(extractObservedOverflowContextWindow(text)).toBe(limit);
    expect(extractObservedOverflowInputTokens(text)).toBe(inputTokens);
  });

  it.each([
    undefined,
    "Prompt too large for this model",
    "request (9842 tokens) exceeds the available context size (0 tokens)",
    "request (9842 tokens) exceeds the available context size (-1 tokens)",
    '400 {"n_ctx":0}',
    '400 {"n_ctx":9259.5}',
    '400 {"n_ctx":1e6}',
    "maximum context length is 99999999999999999999999999999999 tokens",
  ])("does not invent a usable limit: %s", (text) => {
    expect(extractObservedOverflowContextWindow(text)).toBeUndefined();
  });
});
