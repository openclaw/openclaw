import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it } from "vitest";
import plugin from "./index.js";

it("classifies a bare 403 as model access denied only after a sibling works with the same key", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  const model = {
    id: "openai/healthy",
    name: "Healthy model",
    provider: "clawrouter",
    api: "openai-responses",
    baseUrl: "https://router.example/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 4096,
    maxTokens: 100,
  } satisfies Parameters<StreamFn>[0];
  const deniedModel = {
    ...model,
    id: "google/denied",
    api: "google-generative-ai",
    baseUrl: "https://router.example/v1/native/google/v1beta",
  } satisfies Parameters<StreamFn>[0];
  async function request(
    route: Parameters<StreamFn>[0],
    status: number,
    apiKey = "fixture-granted-key",
    errorBody?: string,
  ) {
    const streamFn: StreamFn = (wireModel, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant",
        provider: wireModel.provider,
        model: wireModel.id,
        api: wireModel.api,
        content: [],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: 0,
        stopReason: status === 200 ? "stop" : "error",
        ...(status === 200
          ? {}
          : {
              errorCode: String(status),
              errorMessage: `${status}: ${JSON.stringify({ error: { message: "", code: status, status: status === 403 ? "Forbidden" : "Unauthorized" } })}`,
              errorBody,
            }),
      };
      const observed =
        wireModel.api === "google-generative-ai"
          ? undefined
          : options?.onResponse?.({ status, headers: {} }, wireModel);
      void Promise.resolve(observed).then(() => {
        stream.push(
          status === 200
            ? { type: "done", reason: "stop", message }
            : { type: "error", reason: "error", error: message },
        );
      });
      return stream;
    };
    const wrapped = provider.wrapStreamFn?.({
      provider: "clawrouter",
      modelId: route.id,
      streamFn,
    });
    const response = await (wrapped ?? streamFn)(route, { messages: [] }, { apiKey });
    const message = await response.result();
    return provider.classifyFailoverReason?.({
      provider: "clawrouter",
      status,
      code: message.errorCode,
      errorMessage: message.errorMessage ?? "",
    });
  }

  expect(await request(deniedModel, 403)).toBeUndefined();
  await request(model, 200);
  expect(await request(deniedModel, 403)).toBe("model_access_denied");
  expect(await request(deniedModel, 403, "other-key")).toBeUndefined();
  expect(await request(deniedModel, 403, "fixture-granted-key", "account blocked")).toBeUndefined();
  expect(await request(deniedModel, 401)).toBeUndefined();
  expect(await request(deniedModel, 403)).toBeUndefined();
});
