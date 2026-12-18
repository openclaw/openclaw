import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import type { Model } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterEach, expect, it } from "vitest";
import nvidiaPlugin from "./index.js";
import { buildNvidiaProvider, NVIDIA_DEFAULT_MODEL_ID } from "./provider-catalog.js";

const originalHost = getAiTransportHost();
afterEach(() => configureAiTransportHost(originalHost));

type RequestModel = Partial<Model<"openai-completions">>;

async function captureRequest(
  context: Partial<ProviderWrapStreamFnContext>,
  requestModel: RequestModel = {},
  simple = false,
  thinkingExplicit?: boolean,
  override?: Record<string, unknown>,
) {
  let captured: Record<string, unknown> | undefined;
  configureAiTransportHost({
    ...originalHost,
    buildModelFetch: () => async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(
        (requestModel.baseUrl ?? "https://integrate.api.nvidia.com/v1") + "/chat/completions",
      );
      captured = await request.json();
      return new Response(
        'data: {"id":"fixture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const plugin = await registerSingleProviderPlugin(nvidiaPlugin);
  const model: Model<"openai-completions"> = {
    id: NVIDIA_DEFAULT_MODEL_ID,
    name: "Ultra",
    provider: "nvidia",
    api: "openai-completions",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    input: ["text"],
    reasoning: true,
    contextWindow: 8192,
    maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const base = createOpenAICompletionsTransportStreamFn();
  const wrap = simple ? plugin.wrapSimpleCompletionStreamFn : plugin.wrapStreamFn;
  const { provider, id: modelId, api: sourceApi } = model;
  const streamFn =
    wrap?.({ provider, modelId, model, sourceApi, streamFn: base, ...context }) ?? base;
  const stream = await streamFn(
    { ...model, ...requestModel },
    { messages: [{ role: "user", content: "Reply ok", timestamp: 1 }] },
    {
      apiKey: "synthetic-fixture",
      maxTokens: 8,
      ...(thinkingExplicit !== undefined ? { openclawThinkingExplicit: thinkingExplicit } : {}),
      onPayload: async (payload) => ({
        ...asOptionalObjectRecord(payload),
        temperature: 0.25,
        ...override,
      }),
    },
  );
  const result = await stream.result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(captured).toMatchObject({ temperature: 0.25 });
  expect(captured).not.toHaveProperty("openclawThinkingExplicit");
  return captured;
}

const defaults = { enable_thinking: false, force_nonempty_content: true };
it.each([false, true])("applies Ultra defaults with simple completion %s", async (simple) => {
  const row = buildNvidiaProvider().models.find((model) => model.id === NVIDIA_DEFAULT_MODEL_ID);
  expect(row?.params?.chat_template_kwargs).toEqual(defaults);
  for (const params of [undefined, row?.params]) {
    const direct = await captureRequest({}, { params }, simple);
    expect(direct).toHaveProperty("chat_template_kwargs", defaults);
    expect(direct).not.toHaveProperty("reasoning_effort");
    const automatic = await captureRequest({ thinkingLevel: "high" }, { params }, simple, false);
    expect(automatic).toHaveProperty("chat_template_kwargs", defaults);
    expect(automatic).not.toHaveProperty("reasoning_effort");
  }
  const explicit = await captureRequest({ thinkingLevel: "high" }, {}, simple, true);
  expect(explicit).toHaveProperty("chat_template_kwargs", { ...defaults, enable_thinking: true });
  const disabled = await captureRequest(
    { thinkingLevel: "off" },
    { params: { chat_template_kwargs: { enable_thinking: true, force_nonempty_content: false } } },
    simple,
    true,
  );
  expect(disabled).toHaveProperty("chat_template_kwargs", {
    enable_thinking: false,
    force_nonempty_content: false,
  });
  const final = await captureRequest({}, {}, simple, undefined, {
    chat_template_kwargs: { custom: true },
    reasoning_effort: "low",
  });
  expect(final).toHaveProperty("chat_template_kwargs", { custom: true });
  expect(final).toHaveProperty("reasoning_effort", "low");
});

it.each([
  [{ provider: "other" }, {}],
  [{ modelId: "other" }, {}],
  [{ sourceApi: "openai-responses" }, {}],
  [{}, { id: "nvidia/nemotron-3.5-lightning-30b-a3b" }],
  [{}, { provider: "other" }],
  [{}, { baseUrl: "https://proxy.example/v1" }],
] as const)("leaves unrelated selection %j and request %j alone", async (selected, request) => {
  expect(await captureRequest(selected, request)).not.toHaveProperty("chat_template_kwargs");
});
