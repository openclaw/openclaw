import { setImmediate } from "node:timers/promises";
import OpenAI from "openai";
import { expect, it } from "vitest";
import { collect } from "../../../../test/helpers/async-iterable.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { OpenAIResponsesRequestParams } from "./openai-responses-contracts.js";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import { createResponsesStreamWithRecovery } from "./openai-responses-replay-internal.js";
import { createOpenAIProviderAcceptanceHook } from "./openai-transport-shared.js";
import { withProviderResponseHook } from "./transport-stream-shared.js";
const model = fixtures.createModel({
  id: "gpt-5.6-luna",
  baseUrl: "https://responses.example.test/v1",
});
it("Responses recovery closes the rejected stream before retry", async () => {
  const order: string[] = [];
  const requests: Record<string, unknown>[] = [];
  let firstResponse: Response | undefined;
  const controller = new AbortController();
  const [cleanupStarted, releaseCleanup] = [createDeferred(), createDeferred()];
  let consuming: Promise<unknown[]> | undefined;
  let attempt = 0;
  const client = new OpenAI({
    apiKey: "fixture-key",
    baseURL: model.baseUrl,
    organization: null,
    project: null,
    maxRetries: 0,
    fetch: async (_input, init) => {
      requests.push(await fixtures.requestBody(init));
      order.push(`create:${++attempt}`);
      const error = {
        code: "invalid_encrypted_content",
        message: "could not decrypt the provided encrypted_content",
        type: "invalid_request_error",
      };
      const response = { id: `resp_${attempt}`, output: [] };
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress" } },
        attempt === 2
          ? { type: "response.completed", response: { ...response, status: "completed" } }
          : { type: "response.failed", response: { ...response, status: "failed", error } },
      ];
      const httpResponse = fixtures.sseResponse(events, { "x-request-id": `req_${attempt}` });
      firstResponse ??= httpResponse;
      return httpResponse;
    },
  });
  const reasoning = { type: "reasoning" as const, id: "rs_prior", summary: [] };
  const encrypted = { ...reasoning, encrypted_content: "reasoning-data" };
  const after = { role: "user" as const, content: "After reasoning" };
  const request: OpenAIResponsesRequestParams = {
    model: model.id,
    stream: true,
    input: structuredClone([encrypted, after]),
  };
  try {
    const result = await createResponsesStreamWithRecovery({
      client,
      request,
      buildFullHistoryRequest: () => request,
      requestOptions: { signal: controller.signal },
      model,
      canRetryStream: () => true,
      async *wrapStream({ stream, response }) {
        try {
          yield* withProviderResponseHook({
            stream,
            signal: controller.signal,
            abort: (reason) => controller.abort(reason),
            hook: createOpenAIProviderAcceptanceHook(
              {
                signal: controller.signal,
                onResponse: ({ headers }) => void order.push(`hook:${headers["x-request-id"]}`),
              },
              response,
              model,
            ),
          });
        } finally {
          if (response === firstResponse) {
            order.push("cleanup:req_1");
            cleanupStarted.resolve();
            await releaseCleanup.promise;
          }
          order.push(`close:${response.headers.get("x-request-id")}`);
        }
      },
    });
    expect(order).toEqual(["create:1"]);
    consuming = collect(result.stream);
    await Promise.race([cleanupStarted.promise, consuming]);
    await setImmediate();
    expect(order).toEqual(["create:1", "hook:req_1", "cleanup:req_1"]);
    releaseCleanup.resolve();
    const events = await consuming;
    expect(events).toMatchObject([
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.created", response: { id: "resp_2" } },
      { type: "response.completed", response: { id: "resp_2", status: "completed" } },
    ]);
    expect(order).toEqual([
      "create:1",
      "hook:req_1",
      "cleanup:req_1",
      "close:req_1",
      "create:2",
      "hook:req_2",
      "close:req_2",
    ]);
    expect(requests.map((body) => body.input)).toEqual([
      [encrypted, after],
      [reasoning, after],
    ]);
  } finally {
    releaseCleanup.resolve();
    controller.abort();
    await Promise.allSettled([consuming]);
  }
});
