import { expect, it } from "vitest";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
} from "../../../../src/agents/embedded-agent-helpers/context-overflow-observation.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import type { AssistantMessage } from "../types.js";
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
  observeContextRejection: (_model, errorMessage) => ({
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

/** Rejects one request per entry in `rejections`, then replies. */
async function runTurn(params: {
  rejections?: Rejection[];
  finishReason?: string;
  inputChars?: number;
  contextTokens?: number;
  maxTokens?: number;
  beforeSend?: (payload: Payload) => Payload;
}) {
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
      const model = makeCompletionsModel({
        provider: "custom-local",
        baseUrl,
        reasoning: false,
        contextWindow: 128_000,
        contextTokens: params.contextTokens,
        maxTokens: 32_768,
        compat: { maxTokensField: "max_tokens" },
      });
      // By default OpenClaw estimates 11,000 input tokens: 35,200 / 4 * 1.25.
      const content = "x".repeat(params.inputChars ?? 35_200);
      const context = { ...replyContext(content), systemPrompt: undefined };
      const { beforeSend, maxTokens } = params;
      const options = { apiKey: "synthetic-key", maxTokens };
      if (beforeSend) {
        // The embedded runner applies before_model_request here, on every send.
        modelRequestBodyState(options).encode = async (payload, finalize) => {
          // SAFETY: Chat Completions payloads are JSON objects.
          const edited = beforeSend(payload as Payload);
          return serializeModelRequestBody(finalize ? finalize(edited) : edited);
        };
      }
      const stream = await createOpenAICompletionsTransportStreamFn()(model, context, options);
      result = await stream.result();
    },
  );
  return { caps, result };
}

it.each([
  { source: "SGLang", rejections: [sglangReply, sglangTotal(14_000)], retries: [5_383, 2_383] },
  { source: "vLLM 0.17", rejections: [vllmTotal], retries: [4_959] },
])("fits the reply to the room that $source reports", async ({ rejections, retries }) => {
  const { caps, result } = await runTurn({ rejections });
  expect(caps).toEqual([32_768, ...retries]);
  expect(result?.stopReason, result?.errorMessage).toBe("stop");
});

// Compaction recovery needs an overflow error that still states the limit after redaction.
it.each([
  {
    name: "two shorter replies are rejected",
    turn: { rejections: [vllmLowerBound, vllmLowerBound, vllmLowerBound] },
    expected: [32_768, 29_959, 14_979],
    limit: 40_960,
  },
  {
    name: "the server's count leaves no room",
    turn: { rejections: [sglangReply, sglangTotal(16_380)] },
    expected: [32_768, 5_383],
    limit: 16_384,
  },
  {
    name: "the estimate leaves no room",
    turn: { rejections: [vllmReply], inputChars: 64_000 },
    expected: [32_768],
    limit: 16_384,
  },
  {
    name: "the reply fills a cap shortened from a configured one",
    turn: { rejections: [vllmLowerBound], maxTokens: 4_096, finishReason: "length" },
    expected: [4_096, 2_048],
    limit: 40_960,
  },
])("reports an overflow with the limit when $name", async ({ turn, expected, limit }) => {
  const { caps, result } = await runTurn(turn);
  expect(caps).toEqual(expected);
  expect(result).toMatchObject({ stopReason: "error", content: [] });
  expect(result && isContextOverflow(result)).toBe(true);
  expect(extractObservedOverflowContextWindow(result?.errorMessage)).toBe(limit);
});

const cut = (body: Payload) => (body.max_tokens === 32_768 ? body : { ...body, max_tokens: 1_024 });
const copy = (body: Payload) => ({ ...body, max_completion_tokens: body.max_tokens });

// A fixed cap is not ours. Reporting its length stop as an overflow would compact the chat.
// 43,000 - 1 - 11,000: with that window, the first request already has an automatic cap.
// The user's cap also passes without the retry.
it.each<[string, Parameters<typeof runTurn>[0], number[]]>([
  ["a user fixed the cap", { maxTokens: 4_096 }, [4_096]],
  ["a hook cuts a retry", { rejections: [sglangTotal(14_000)], beforeSend: cut }, [32_768, 1_024]],
  ["a hook cuts an automatic cap", { contextTokens: 43_000, beforeSend: cut }, [1_024]],
  ["a hook copies an automatic cap", { contextTokens: 43_000, beforeSend: copy }, [31_999]],
])("keeps a length stop when %s", async (_name, turn, expected) => {
  const { caps, result } = await runTurn({ ...turn, finishReason: "length" });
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
  const { caps, result } = await runTurn({ rejections: [sglangReply, sglangReply], beforeSend });
  expect(caps).toEqual([cap]);
  expect(result?.errorMessage).toContain("at most 16384 completion tokens");
  expect(result?.errorMessage).not.toContain("Context length exceeded");
});
