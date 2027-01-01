import type { IncomingHttpHeaders } from "node:http";
import { json as readJson } from "node:stream/consumers";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { expect, it } from "vitest";
import type { Context } from "../../llm/types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import type { StreamFn } from "../runtime/index.js";
import { completeWithPreparedSimpleCompletionModel } from "../simple-completion-execution.js";
import { completionChunk, startCompletionServer } from "../simple-completion.test-support.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { applyExtraParamsToAgent } from "./extra-params.js";
import { resolveEmbeddedAgentStream } from "./stream-resolution.js";

async function requestyModel(modelId: string, reasoning = false) {
  const { default: requestyPlugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: "requesty", artifactBasename: "index.js" });
  const plugin = await registerSingleProviderPlugin(requestyPlugin);
  return attachModelProviderRuntimePluginHandle(
    makeProviderModelFixture({
      provider: "requesty",
      id: modelId,
      api: "openai-completions",
      baseUrl: "https://router.requesty.ai/v1/",
      reasoning,
    }),
    { provider: "requesty", modelId, config: {}, plugin },
  );
}

it.each(["deepseek-v4-pro", "mimo-v2.5-pro"])(
  "keeps reasoning replay and attribution on Requesty %s",
  async (modelId) => {
    const model = await requestyModel(modelId, true);
    const payload = {
      messages: [{ role: "assistant", content: "Earlier answer", tool_calls: [] }],
    };
    let headers: NonNullable<Parameters<StreamFn>[2]>["headers"];
    const base: StreamFn = async (requestModel, _context, options) => {
      headers = options?.headers;
      await options?.onPayload?.(payload, requestModel);
      return createAssistantMessageEventStream();
    };
    const agent = { streamFn: base };
    applyExtraParamsToAgent(
      agent,
      {},
      "requesty",
      modelId,
      undefined,
      "high",
      undefined,
      undefined,
      model,
    );
    await agent.streamFn(model, { messages: [] });
    expect(headers).toMatchObject({ "X-Title": "OpenClaw", "HTTP-Referer": "https://openclaw.ai" });
    expect(payload).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
      messages: [{ role: "assistant", reasoning_content: "" }],
    });
  },
);

it("sends provider-owned attribution for embedded and simple completions", async () => {
  const model = await requestyModel("anthropic/claude-sonnet-4-6");
  const context: Context = {
    systemPrompt: "Answer in one sentence.",
    messages: [{ role: "user", content: "Describe a fern.", timestamp: 1 }],
  };
  const options = {
    sessionId: "requesty-wire",
    headers: { "http-referer": "https://caller.invalid", "x-title": "Caller", "X-Custom": "kept" },
  };
  const apiKey = "synthetic-test-key";
  const requests: Array<{ headers: IncomingHttpHeaders; body: unknown }> = [];
  await using server = await startCompletionServer((req, res) => {
    void readJson(req).then((body) => {
      requests.push({ headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(completionChunk("Ferns have fronds.", model.id));
    });
  });
  const host = getAiTransportHost();
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      const request = new Request(input, init);
      expect(request.method).toBe("POST");
      expect(request.url).toBe(new URL("chat/completions", model.baseUrl).href);
      return fetch(`${server.baseUrl}/chat/completions`, init);
    },
  });
  try {
    const agent = resolveEmbeddedAgentStream({
      llmRuntime: defaultLlmRuntime,
      currentStreamFn: undefined,
      model,
      sessionId: options.sessionId,
      resolvedApiKey: apiKey,
    });
    applyExtraParamsToAgent(
      agent,
      {},
      model.provider,
      model.id,
      undefined,
      undefined,
      undefined,
      undefined,
      model,
    );
    const embedded = await (await agent.streamFn(model, context, options)).result();
    const simple = await completeWithPreparedSimpleCompletionModel({
      model,
      context,
      options,
      auth: { mode: "api-key", source: "test", apiKey },
    });
    expect([embedded.stopReason, simple.stopReason]).toEqual(["stop", "stop"]);
    expect(requests).toHaveLength(2);
    for (const [index, { headers, body }] of requests.entries()) {
      expect(headers, index === 0 ? "embedded" : "simple").toMatchObject({
        "http-referer": "https://openclaw.ai",
        "x-title": "OpenClaw",
        "x-custom": "kept",
      });
      expect(body).toMatchObject({ model: model.id, stream: true });
      expect(body).toHaveProperty("messages", [
        { role: "system", content: context.systemPrompt },
        { role: "user", content: "Describe a fern." },
      ]);
      expect(body).not.toHaveProperty("auto_cache");
      expect(body).not.toHaveProperty("cache_control");
    }
  } finally {
    configureAiTransportHost(host);
  }
});
