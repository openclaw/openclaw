import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../types.js";
import { createZeroUsage } from "../usage.test-support.js";
import { isContextOverflow, matchesContextOverflowMessage } from "./overflow.js";

type ContextUsage = AssistantMessage["usage"]["contextUsage"];

function errorMessage(message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "test-api",
    provider: "test-provider",
    model: "test-model",
    usage: createZeroUsage(),
    stopReason: "error",
    errorMessage: message,
    timestamp: 1,
  };
}

function successfulMessage(contextUsage?: ContextUsage): AssistantMessage {
  return {
    ...errorMessage(""),
    usage: {
      ...createZeroUsage(),
      input: 12,
      output: 15_104,
      cacheRead: 1_100_000,
      cacheWrite: 93_130,
      ...(contextUsage ? { contextUsage } : {}),
      totalTokens: 1_208_246,
    },
    stopReason: "stop",
    errorMessage: undefined,
  };
}

describe("provider overflow messages", () => {
  it.each([
    [
      "invalid_request_error",
      "litellm.ContextWindowExceededError: litellm.BadRequestError: litellm._pre_call_checks: Context Window exceeded for given call. No models have context window large enough for this call.",
    ],
    [
      "server_error",
      "Upstream request failed: [400003] Input tokens exceed the model context limit.",
    ],
  ])("recognizes a compatible provider's %s overflow", (type, message) => {
    const text = JSON.stringify({ error: { type, param: null, code: null, message } });
    expect(isContextOverflow(errorMessage(text))).toBe(true);
    expect(matchesContextOverflowMessage(text, "failover-explicit")).toBe(true);
  });
  it.each([
    ["1048576 bytes", false],
    ["1,048,576 bytes", false],
    ["8192 tokens", true],
    ["8192", true],
  ] as const)("distinguishes a request limit of %s from a byte cap", (limit, overflow) => {
    expect(isContextOverflow(errorMessage(`Request exceeds the limit of ${limit}`))).toBe(overflow);
  });

  it.each(
    [400, 413].flatMap((status) =>
      ["", "status code"].flatMap((label) =>
        [" ", "  ", "\t"].flatMap((separator) =>
          [false, true].map((uppercase) => {
            const text = [status, label, "(no body)"].filter(Boolean).join(separator);
            return { text: uppercase ? text.toUpperCase() : text, overflow: status === 413 };
          }),
        ),
      ),
    ),
  )(
    "classifies bodyless HTTP status without inventing context evidence: $text",
    ({ text, overflow }) => {
      expect(isContextOverflow(errorMessage(text), 262_144)).toBe(overflow);
    },
  );

  it.each([
    { type: "provider_refusal", overflow: false },
    { type: "provider_fallback", overflow: true },
  ])("preserves $type when the error text mentions overflow", ({ type, overflow }) => {
    const message = errorMessage("prompt is too long: 1200 tokens > 1000 maximum");
    message.diagnostics = [{ type, timestamp: 1 }];
    expect(isContextOverflow(message, 1000)).toBe(overflow);
  });

  it.each([
    "Context window exceeded: estimated input 35137 leaves only 0 output tokens within the 32768-token context.",
    "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 32768. Given: 28897 `inputs` tokens and 3872 `max_new_tokens`",
    "Input validation error: `inputs` must have less than 32768 tokens. Given: 40000",
    "Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input.",
    "400 <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 202745]",
    '400 {"code":20015,"message":"length of prompt_tokens (51353) must be less than max_seq_len (32768).","data":null}',
    "400 The decoder prompt (length 40000) is longer than the maximum model length of 32768. Make sure that `max_model_len` is no smaller than the number of text tokens.",
    "400 The decoder prompt (length 32768) plus the number of requested output tokens (at least 1) is longer than the maximum model length of 32768.",
    "400 The engine prompt length 40000 exceeds the max_model_len 32768. Please reduce prompt.",
  ])("detects %s", (text) => {
    expect(isContextOverflow(errorMessage(text), 262_144)).toBe(true);
  });

  it("does not compact an output-only TGI validation error", () => {
    const text = "Input validation error: `max_new_tokens` must be <= 4096. Given: 8192";
    expect(isContextOverflow(errorMessage(text))).toBe(false);
  });
  it("does not compact an output-only SiliconFlow parameter error", () => {
    const text =
      '400 {"code":20015,"message":"max_tokens must be less than or equal to 16384.","data":null}';
    expect(isContextOverflow(errorMessage(text))).toBe(false);
  });
  it("does not compact a vLLM output-only max_tokens validation error", () => {
    const text = "400 max_tokens must be at least 1, got -5.";
    expect(isContextOverflow(errorMessage(text))).toBe(false);
  });
  it("recognizes the provider input-length wording in the strict failover scope", () => {
    const text = "input length 14295 tokens exceeds the model limit";
    expect(matchesContextOverflowMessage(text, "failover-explicit")).toBe(true);
  });
  it.each<[ContextUsage, number, boolean]>([
    [{ state: "available", promptTokens: 148_874, totalTokens: 163_978 }, 1_000_000, false],
    [{ state: "unavailable" }, 1_000_000, false],
    [undefined, 1_150_000, true],
  ])("uses context %j before billing usage", (context, window, overflow) => {
    expect(isContextOverflow(successfulMessage(context), window)).toBe(overflow);
  });
});
