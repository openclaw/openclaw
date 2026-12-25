import { expect, it } from "vitest";
import {
  replyContext,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";

const sglang =
  "max_tokens is too large: 32768.This model supports at most 16384 completion tokens.";
const vllm =
  "max_tokens=32768 cannot be greater than max_model_len=16384. Please request fewer output tokens.";

/** The server rejects a request that has a reply limit, then answers or sends the second error. */
async function run(
  rejection: string,
  secondError?: string,
  secondStatus = 400,
  cancel?: AbortController,
) {
  const limits: unknown[] = [];
  let outcome: string | undefined;
  await withServer(
    (_request, response, body) => {
      const { max_tokens: limit }: { max_tokens?: number } = JSON.parse(body);
      limits.push(limit);
      if (limit === undefined && cancel) {
        cancel.abort();
        return;
      }
      const message = limit === undefined ? secondError : rejection;
      if (message) {
        const status = limit === undefined ? secondStatus : 400;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message } }));
        return;
      }
      startSse(response);
      writeSse(response, makeCompletionsChunk({ content: "Hello." }, "stop"));
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const model = {
        ...makeCompletionsModel({ baseUrl, contextWindow: 128_000, maxTokens: 32_768 }),
        compat: { maxTokensField: "max_tokens" as const },
      };
      const stream = await createOpenAICompletionsTransportStreamFn()(model, replyContext(), {
        apiKey: "test",
        signal: cancel?.signal,
      });
      const { stopReason, errorMessage } = await stream.result();
      outcome = stopReason === "aborted" ? stopReason : (errorMessage ?? stopReason);
    },
  );
  return { limits, outcome };
}

it.each([sglang, vllm])("resends without a rejected reply limit: %s", async (error) => {
  await expect(run(error)).resolves.toEqual({ limits: [32_768, undefined], outcome: "stop" });
});

it("keeps the first error when the server needs a reply limit", async () => {
  const { limits, outcome } = await run(sglang, "Missing required parameter: max_tokens");
  expect(limits).toEqual([32_768, undefined]);
  expect(outcome).toContain("is too large: 32768");
});

it.each([
  // Compaction reads this one.
  [400, "The input (20000 tokens) is longer than the model's context length (16384 tokens)."],
  [400, "Invalid schema for function 'write'"],
  [429, "Rate limit exceeded: too many tokens per minute"],
  [500, "Internal server error"],
])("reports the second error when the resend gets %i: %s", async (status, message) => {
  const { limits, outcome } = await run(sglang, message, status);
  expect(limits).toEqual([32_768, undefined]);
  expect(outcome).toContain(message);
});

it("reports a cancel during the resend as a cancel", async () => {
  const cancel = new AbortController();
  const { limits, outcome } = await run(sglang, "Internal server error", 500, cancel);
  expect(limits).toEqual([32_768, undefined]);
  expect(outcome).toBe("aborted");
});
