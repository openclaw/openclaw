import { expect, it, vi } from "vitest";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
} from "../../../../src/agents/embedded-agent-helpers/context-overflow-observation.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import type { AssistantMessage, Context } from "../types.js";
import { isContextOverflow } from "../utils/overflow.js";
import { modelRequestBodyState, serializeModelRequestBody } from "./model-request-body.js";
import {
  replyContext,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";

configureAiTransportHost({
  ...getAiTransportHost(),
  readContextRejection: (errorMessage) => ({
    contextWindow: extractObservedOverflowContextWindow(errorMessage),
    inputTokens: extractObservedOverflowInputTokens(errorMessage),
  }),
});

type Rejection = (cap: number) => object;

// SGLang sends error fields at the top level. vLLM nests them under "error".
const sglang = (message: string) => ({ object: "error", message, type: "BadRequestError" });
const nested = (message: string) => ({ error: { message, type: "BadRequestError", code: 400 } });

const sglangReply: Rejection = (cap) =>
  sglang(
    `max_completion_tokens is too large: ${cap}.This model supports at most 16384 completion tokens.`,
  );
const sglangTotal =
  (input: number): Rejection =>
  (cap) =>
    sglang(
      `Requested token count exceeds the model's maximum context length of 16384 tokens. You requested a total of ${input + cap} tokens: ${input} tokens from the input messages and ${cap} tokens for the completion.`,
    );
const vllmReply: Rejection = (cap) =>
  nested(
    `max_tokens=${cap} cannot be greater than max_model_len=max_total_tokens=16384. Please request fewer output tokens.`,
  );
const vllmLowerBound: Rejection = (cap) =>
  nested(
    `This model's maximum context length is 40960 tokens. However, you requested ${cap} output tokens and your prompt contains at least ${40_961 - cap} input tokens, for a total of at least 40961 tokens.`,
  );
const vllmTotal: Rejection = (cap) =>
  nested(
    `You passed 36000 input tokens and requested ${cap} output tokens. However, the model's context length is only 40960 tokens, resulting in a maximum input length of ${40_960 - cap} tokens.`,
  );

type Payload = Record<string, unknown>;

type Run = {
  turns?: { chars?: number; path?: string; minutesLater?: number; cachePrewarm?: true }[];
  rejections?: Rejection[];
  finishReason?: string;
  tools?: Context["tools"];
  contextWindow?: number;
  maxTokens?: number;
  beforeSend?: (payload: Payload) => Payload;
};

/** Sends the turns to a new server. It rejects one request per `rejections` entry, then replies. */
async function run(params: Run) {
  const { finishReason = "stop" } = params;
  const caps: unknown[] = [];
  let result: AssistantMessage | undefined;
  await withServer(
    (_request, response, body) => {
      const rejection = params.rejections?.[caps.length];
      const payload: { max_tokens?: number; max_completion_tokens: number } = JSON.parse(body);
      const cap = payload.max_tokens ?? payload.max_completion_tokens;
      caps.push(cap);
      if (rejection) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(rejection(cap)));
        return;
      }
      startSse(response);
      writeSse(response, makeCompletionsChunk({ content: "Hello." }, finishReason));
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const { beforeSend, maxTokens, tools = [] } = params;
      const options = { apiKey: "synthetic-key", maxTokens };
      if (beforeSend) {
        // The embedded runner applies before_model_request here, on every send.
        modelRequestBodyState(options).encode = async (payload, finalize) => {
          // SAFETY: Chat Completions payloads are JSON objects.
          const edited = beforeSend(payload as Payload);
          return serializeModelRequestBody(finalize ? finalize(edited) : edited);
        };
      }
      // By default OpenClaw estimates 11,000 input tokens: 35,200 / 4 * 1.25.
      for (const turn of params.turns ?? [{}]) {
        const { chars = 35_200, path = "", minutesLater = 0, cachePrewarm } = turn;
        const model = makeCompletionsModel({
          provider: "custom-local",
          baseUrl: baseUrl + path,
          reasoning: false,
          contextWindow: params.contextWindow ?? 128_000,
          maxTokens: 32_768,
          compat: { maxTokensField: "max_tokens" },
        });
        const context = { ...replyContext("x".repeat(chars)), systemPrompt: undefined, tools };
        const now = Date.now() + minutesLater * 60_000;
        vi.useFakeTimers({ toFake: ["Date"], now });
        const stream = await createOpenAICompletionsTransportStreamFn()(model, context, {
          ...options,
          cachePrewarm,
        });
        result = await stream.result().finally(() => vi.useRealTimers());
      }
    },
  );
  return { caps, result };
}

// The first turn teaches the limit of 40,960. It applies to one address for five minutes.
const learned = { rejections: [vllmLowerBound] };
const filled = { ...learned, finishReason: "length" };
const narrow = { ...learned, contextWindow: 45_000 };
const tools = [{ name: "read", description: "Read a file", parameters: { type: "object" } }];

it.each<[string, Run, number[]]>([
  ["by SGLang's count", { rejections: [sglangReply, sglangTotal(14_000)] }, [5_383, 2_383]],
  ["by the count of vLLM 0.17", { rejections: [vllmTotal] }, [4_959]],
  // The estimate of 15,000 leaves less than the minimum, but it can be too high.
  ["at the minimum", { rejections: [sglangReply], tools, turns: [{ chars: 48_000 }] }, [2_048]],
  ["in the small room of a chat without tools", { ...learned, turns: [{ chars: 128_000 }] }, [959]],
  ["at another address", { ...learned, turns: [{}, { path: "/b" }] }, [29_959, 32_768]],
  ["after five minutes", { ...learned, turns: [{}, { minutesLater: 5 }] }, [29_959, 32_768]],
  ["of a prewarm", { ...filled, turns: [{}, { cachePrewarm: true }] }, [29_959, 1]],
  // 45,000 - 1 - 41,000: a learned limit never refuses what the configured window allows.
  ["past the learned limit", { ...narrow, turns: [{}, { chars: 131_200 }] }, [29_959, 3_999]],
])("completes a reply %s", async (_name, params, retries) => {
  const { caps, result } = await run(params);
  expect(caps).toEqual([32_768, ...retries]);
  expect(result?.stopReason, result?.errorMessage).toBe("stop");
});

const allRejected = { rejections: Array.from({ length: 4 }, () => vllmLowerBound) };
const redacted = { rejections: [vllmReply, vllmReply], turns: [{ chars: 64_000 }] };

// Compaction recovery needs an overflow error that still states the limit after redaction.
it.each<[string, Run, number[], number]>([
  ["every retry is rejected", allRejected, [32_768, 29_959, 14_979, 2_048], 40_960],
  ["no room is left", { rejections: [sglangReply, sglangTotal(16_380)] }, [32_768, 5_383], 16_384],
  ["the server's own text is redacted", redacted, [32_768, 2_048], 16_384],
  ["the reply fills a shorter cap", { ...filled, maxTokens: 4_096 }, [4_096, 2_048], 40_960],
  ["it fills a learned cap", { ...filled, turns: [{}, {}] }, [32_768, 29_959, 29_959], 40_960],
])("reports an overflow with the limit when %s", async (_name, params, expected, limit) => {
  const { caps, result } = await run(params);
  expect(caps).toEqual(expected);
  expect(result).toMatchObject({ stopReason: "error", content: [] });
  expect(result && isContextOverflow(result)).toBe(true);
  expect(extractObservedOverflowContextWindow(result?.errorMessage)).toBe(limit);
});

const cut = (body: Payload) => (body.max_tokens === 32_768 ? body : { ...body, max_tokens: 1_024 });
const copy = (body: Payload) => ({ ...body, max_completion_tokens: body.max_tokens });

// A fixed cap is not ours. Reporting its length stop as an overflow would compact the chat.
// 43,000 - 1 - 11,000: with that window, the first request already has an automatic cap.
it.each<[string, Run, number[]]>([
  // 40,960 - 1 - 40,500 is less than 512, but a learned limit does not cut such a small cap.
  ["it was 512", { ...narrow, maxTokens: 512, turns: [{}, { chars: 129_600 }] }, [512, 256, 512]],
  ["a hook cuts a retry", { rejections: [sglangTotal(14_000)], beforeSend: cut }, [32_768, 1_024]],
  ["a hook cuts an automatic cap", { contextWindow: 43_000, beforeSend: cut }, [1_024]],
  ["a hook copies an automatic cap", { contextWindow: 43_000, beforeSend: copy }, [31_999]],
])("keeps a length stop when %s", async (_name, turn, expected) => {
  const { caps, result } = await run({ ...turn, finishReason: "length" });
  expect(caps).toEqual(expected);
  expect(result?.stopReason, result?.errorMessage).toBe("length");
});

// These also pass without the retry. They keep it from sending a request that cannot work.
it.each<[string, (body: Payload) => Payload, unknown]>([
  ["fixes the cap", (body) => ({ ...body, max_tokens: 30_000 }), 30_000],
  ["writes the cap as text", (body) => ({ ...body, max_tokens: "32768" }), "32768"],
  ["copies the cap to the other field", copy, 32_768],
  ["moves the cap to that field", (body) => ({ ...copy(body), max_tokens: undefined }), 32_768],
])("sends once when a hook %s", async (_name, beforeSend, cap) => {
  const { caps, result } = await run({ rejections: [sglangReply, sglangReply], beforeSend });
  expect(caps).toEqual([cap]);
  expect(result?.errorMessage).toContain("at most 16384 completion tokens");
  expect(result?.errorMessage).not.toContain("Context length exceeded");
});
