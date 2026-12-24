import { describe, expect, it } from "vitest";
import {
  extractObservedOverflowTokenCount,
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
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
  // Every length rejection of SGLang v0.5.5 to v1.0.1 and vLLM v0.8.5 to v0.35.0. A missed limit
  // skips the retry. A lower bound read as a count makes the retry too long.
  it.each<[string, number | undefined, number | undefined, string[]]>([
    [
      "a limit without a usable count",
      40960,
      undefined,
      [
        "max_completion_tokens is too large: 65536.This model supports at most 40960 completion tokens.",
        "max_tokens=65536 cannot be greater than max_model_len=max_total_tokens=40960. Please request fewer output tokens.",
        "max_completion_tokens=65536 cannot be greater than max_model_len=40960. Please request fewer output tokens. (parameter=max_completion_tokens, value=65536)",
        "This model's maximum context length is 40960 tokens. However, your prompt contains 900000 characters (more than 819200 characters, which is the upper bound for 40960 input tokens).",
        "You passed 8193 input tokens and requested 32768 output tokens. However, the model's context length is only 40960 tokens, resulting in a maximum input length of 8192 tokens.",
        "This model's maximum context length is 40960 tokens. However, you requested 32768 output tokens and your prompt contains at least 8193 input tokens, for a total of at least 40961 tokens.",
        "This model's maximum context length is 40960 tokens. However, you requested 45000 tokens in the messages, Please reduce the length of the messages.",
      ],
    ],
    [
      "a limit and an input that leaves room",
      40960,
      11000,
      [
        "Requested token count exceeds the model's maximum context length of 40960 tokens. You requested a total of 43768 tokens: 11000 tokens from the input messages and 32768 tokens for the completion.",
        "Requested token count exceeds the model's maximum context length. This model's maximum context length is 40960 tokens on this server. You requested a total of 43768 tokens: 11000 tokens from the input messages and 32768 tokens for the completion.",
        "This model's maximum context length is 40960 tokens. However, you requested 32768 output tokens and your prompt contains 11000 input tokens, for a total of 43768 tokens.",
        "'max_tokens' or 'max_completion_tokens' is too large: 32768. This model's maximum context length is 40960 tokens and your request has 11000 input tokens (32768 > 40960 - 11000).",
        "This model's maximum context length is 40960 tokens. However, you requested 43768 tokens (11000 in the messages, 32768 in the completion).",
      ],
    ],
    [
      "a limit and an input over it",
      40960,
      45000,
      [
        "The input (45000 tokens) is longer than the model's context length (40960 tokens).",
        "Input length (45000 tokens) exceeds the maximum allowed length (40960 tokens). This model's maximum context length is 40960 tokens on this server.",
        "This model's maximum context length is 40960 tokens. However, your prompt contains at least 45000 input tokens, which exceeds this limit even without any output tokens. (parameter=input_tokens, value=45000)",
        "This model's maximum context length is 40960 tokens. However, your request has 45000 input tokens. Please reduce the length of the input messages.",
        "The decoder prompt (length 45000) is longer than the maximum model length of 40960.",
      ],
    ],
    [
      "nothing from OpenAI's limit on the reply alone",
      undefined,
      undefined,
      [
        "max_completion_tokens is too large: 32768. This model supports at most 16384 completion tokens, whereas you provided 32768.",
      ],
    ],
  ])("reads %s", (_name, limit, inputTokens, texts) => {
    for (const text of texts) {
      expect(extractObservedOverflowContextWindow(text), text).toBe(limit);
      expect(extractObservedOverflowInputTokens(text), text).toBe(inputTokens);
    }
  });

  it.each<[string, number, number]>([
    [
      "request (9842 tokens) exceeds the available context size (9259 tokens), try increasing it",
      9842,
      9259,
    ],
    [
      "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (8500 in the messages, 500 in the completion).",
      9000,
      8192,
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
  ])("reads both counts: %s", (text, tokens, limit) => {
    expect(extractObservedOverflowTokenCount(text)).toBe(tokens);
    expect(extractObservedOverflowContextWindow(text)).toBe(limit);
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
