import { expect, it } from "vitest";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
} from "../../../../src/agents/embedded-agent-helpers/context-overflow-observation.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import type { OpenAICompletionsOptions } from "../provider-options.js";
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
  readContextRejection: (errorMessage) => {
    const contextWindow = extractObservedOverflowContextWindow(errorMessage);
    const inputTokens = extractObservedOverflowInputTokens(errorMessage);
    return contextWindow === undefined ? undefined : { contextWindow, inputTokens };
  },
});

type Rejection = (cap: number) => object;

// SGLang sends error fields at the top level. vLLM and OpenAI nest them under "error".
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

type Payload = Record<string, unknown>;

/** Rejects one request per entry in `rejections`, then replies. */
async function runTurn(params: {
  rejections?: Rejection[];
  rejectionStatus?: number;
  finishReason?: string;
  inputChars?: number;
  contextTokens?: number;
  maxTokens?: number;
  onPayload?: OpenAICompletionsOptions["onPayload"];
  beforeSend?: (payload: Payload) => Payload;
}) {
  const { finishReason = "stop" } = params;
  const caps: number[] = [];
  let result: AssistantMessage | undefined;
  await withServer(
    (_request, response, body) => {
      const rejection = params.rejections?.[caps.length];
      const { max_tokens: cap }: { max_tokens: number } = JSON.parse(body);
      caps.push(cap);
      if (rejection) {
        response.writeHead(params.rejectionStatus ?? 400, { "content-type": "application/json" });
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
      const { beforeSend, maxTokens, onPayload } = params;
      const options = { apiKey: "synthetic-key", maxTokens, onPayload };
      if (beforeSend) {
        // The embedded runner applies before_model_request here, on every send.
        modelRequestBodyState(options).encode = async (payload) =>
          // SAFETY: Chat Completions payloads are JSON objects.
          serializeModelRequestBody(beforeSend(payload as Payload));
      }
      const stream = await createOpenAICompletionsTransportStreamFn()(model, context, options);
      result = await stream.result();
    },
  );
  return { caps, result };
}

it.each([
  {
    name: "to the estimated room, then to the room by the server's count",
    rejections: [sglangReply, sglangTotal(14_000)],
    expected: [32_768, 5_383, 2_383],
  },
  {
    name: "to half when the estimate was too low",
    rejections: [vllmLowerBound, vllmLowerBound],
    expected: [32_768, 29_959, 14_979],
  },
])("shortens a rejected reply $name", async ({ rejections, expected }) => {
  const { caps, result } = await runTurn({ rejections });
  expect(caps).toEqual(expected);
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

// A hook's cap is not ours. Reporting its length stop as an overflow would compact the chat.
it.each([
  { name: "a resent cap", turn: { rejections: [sglangTotal(14_000)] }, expected: [32_768, 1_024] },
  // 42,999 - 11,000: the first request already has an automatic cap.
  { name: "the first automatic cap", turn: { contextTokens: 43_000 }, expected: [1_024] },
])("keeps a length stop when a hook lowers $name", async ({ turn, expected }) => {
  const { caps, result } = await runTurn({
    ...turn,
    finishReason: "length",
    beforeSend: (payload) =>
      payload.max_tokens === 32_768 ? payload : { ...payload, max_tokens: 1_024 },
  });
  expect(caps).toEqual(expected);
  expect(result?.stopReason, result?.errorMessage).toBe("length");
});

const openAiOutputLimit =
  "max_completion_tokens is too large: 32768. This model supports at most 16384 completion tokens, whereas you provided 32768.";

// These also pass without the retry. They keep it away from caps and errors that are not its own.
it.each<{ name: string; turn: Parameters<typeof runTurn>[0]; caps: number[]; error?: string }>([
  {
    name: "extra_body fixed the cap",
    turn: {
      rejections: [sglangReply],
      onPayload: (payload) => {
        // SAFETY: Chat Completions payloads are JSON objects. extra_body edits them in place.
        Object.assign(payload as object, { max_tokens: 30_000 });
      },
    },
    caps: [30_000],
    error: "at most 16384 completion tokens",
  },
  {
    name: "a hook fixed the cap",
    turn: { rejections: [sglangReply], beforeSend: (body) => ({ ...body, max_tokens: 30_000 }) },
    caps: [30_000],
    error: "at most 16384 completion tokens",
  },
  {
    name: "OpenAI states its output limit",
    turn: { rejections: [() => nested(openAiOutputLimit)] },
    caps: [32_768],
    error: openAiOutputLimit,
  },
  {
    name: "the status is not 400",
    turn: { rejections: [sglangReply], rejectionStatus: 429 },
    caps: [32_768],
    error: "at most 16384 completion tokens",
  },
  {
    name: "a hook failed before anything was sent",
    turn: {
      beforeSend: () => {
        throw new Error("maximum context length is 40960 tokens");
      },
    },
    caps: [],
    error: "maximum context length is 40960 tokens",
  },
  {
    name: "the reply filled a configured cap",
    turn: { maxTokens: 4_096, finishReason: "length" },
    caps: [4_096],
  },
])("leaves the result alone when $name", async ({ turn, caps: expected, error }) => {
  const { caps, result } = await runTurn(turn);
  expect(caps).toEqual(expected);
  expect(result?.stopReason).toBe(error ? "error" : "length");
  expect(result?.errorMessage ?? "").toContain(error ?? "");
  expect(result?.errorMessage ?? "").not.toContain("Context length exceeded");
});
