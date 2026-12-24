import { expect, it } from "vitest";
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
} from "../../../../src/agents/embedded-agent-helpers/context-overflow-observation.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import type { OpenAICompletionsOptions } from "../provider-options.js";
import type { AssistantMessage } from "../types.js";
import {
  replyContext,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";

const contextLimit = 40_960;
const serverInputTokens = 20_000;
const defaultMaxTokens = 32_768;

configureAiTransportHost({
  ...getAiTransportHost(),
  observeContextRejection: (_model, errorMessage) => {
    const contextWindow = extractObservedOverflowContextWindow(errorMessage);
    const inputTokens = extractObservedOverflowInputTokens(errorMessage);
    return contextWindow === undefined ? undefined : { contextWindow, inputTokens };
  },
});

function rejectionBody(wording: "sglang" | "vllm", input: number, output: number) {
  const message =
    wording === "sglang"
      ? `Requested token count exceeds the model's maximum context length of ${contextLimit} tokens. You requested a total of ${input + output} tokens: ${input} tokens from the input messages and ${output} tokens for the completion.`
      : `This model's maximum context length is ${contextLimit} tokens. However, you requested ${output} output tokens and your prompt contains at least ${contextLimit - output + 1} input tokens.`;
  const error = { object: "error", message, type: "BadRequestError", param: null, code: 400 };
  // SGLang sends these fields at the top level. vLLM nests them under "error".
  return wording === "sglang" ? error : { error };
}

async function runTurns(params: {
  turns?: number;
  wording?: "sglang" | "vllm";
  rejectAll?: boolean;
  finishReason?: string;
  inputTokens?: number;
  maxTokens?: number;
  onPayload?: OpenAICompletionsOptions["onPayload"];
}) {
  const { wording = "sglang", finishReason = "stop" } = params;
  const { inputTokens = serverInputTokens, maxTokens = defaultMaxTokens } = params;
  const caps: number[] = [];
  const results: AssistantMessage[] = [];
  await withServer(
    (_request, response, body) => {
      const cap: number = JSON.parse(body).max_tokens;
      caps.push(cap);
      if (params.rejectAll || inputTokens + cap > contextLimit) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(rejectionBody(wording, inputTokens, cap)));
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
        maxTokens,
        compat: { maxTokensField: "max_tokens" },
      });
      // OpenClaw estimates 11,000 input tokens: 35,200 / 4 * 1.25.
      const context = { ...replyContext("x".repeat(35_200)), systemPrompt: undefined };
      const options = { apiKey: "synthetic-key", onPayload: params.onPayload };
      for (let turn = 0; turn < (params.turns ?? 1); turn++) {
        const stream = createOpenAICompletionsTransportStreamFn()(model, context, options);
        results.push(await (await stream).result());
      }
    },
  );
  return { caps, results };
}

it.each([
  { name: "the server's input count", wording: "sglang", cap: 20_959 },
  // Half of 40,959 - 11,000. The whole remainder would be rejected again.
  { name: "half the estimated room without a count", wording: "vllm", cap: 14_979 },
  {
    name: "half a small reply limit without a count",
    wording: "vllm",
    inputTokens: 38_000,
    maxTokens: 4_096,
    cap: 2_048,
  },
] as const)("shortens each rejected reply using $name", async ({ cap, ...params }) => {
  const { caps, results } = await runTurns({ ...params, turns: 2 });
  const first = "maxTokens" in params ? params.maxTokens : defaultMaxTokens;
  expect(caps).toEqual([first, cap, first, cap]);
  for (const result of results) {
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(result.content).toContainEqual(expect.objectContaining({ text: "Hello." }));
  }
});

it.each([
  { name: "rejected again", params: { rejectAll: true }, error: "context length of 40960 tokens" },
  { name: "cut off", params: { finishReason: "length" }, error: "Context length exceeded" },
])("reports an overflow when the shorter reply is $name", async ({ params, error }) => {
  const { caps, results } = await runTurns(params);
  expect(caps).toEqual([32_768, 20_959]);
  expect(results[0]).toMatchObject({ stopReason: "error", content: [] });
  expect(results[0]?.errorMessage).toContain(error);
});

// Also passes without the retry: it keeps the retry from replacing a cap the user fixed in
// extra_body, which edits the payload in place.
it("does not retry when the payload hook fixed the output cap", async () => {
  const { caps, results } = await runTurns({
    onPayload: (payload) => {
      // SAFETY: Chat Completions payloads are JSON objects.
      Object.assign(payload as object, { max_tokens: 30_000 });
    },
  });
  expect(caps).toEqual([30_000]);
  expect(results[0]?.stopReason).toBe("error");
});
