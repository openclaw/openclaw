import { getAiTransportHost } from "@openclaw/ai";
import { afterEach, expect, it, vi } from "vitest";
import { resolveAgentReasoningOption } from "../../../packages/agent-core/src/reasoning.js";
import { createAnthropicResponse } from "../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { resolveThinkingSelectionForModel } from "../../auto-reply/thinking.js";
import { clearLiveCatalogCacheForTests } from "../../plugin-sdk/provider-catalog-live-runtime.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import "../ai-transport-runtime-host.js";
import { applyExtraParamsToAgent } from "./extra-params.js";
import { prepareEmbeddedThinking } from "./utils.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearLiveCatalogCacheForTests();
});
it.each([undefined, "off", "high"] as const)(
  "sends the account model with caller thinking %s",
  async (requested) => {
    const provider = "minimax",
      id = "sample-chat",
      key = "synthetic-key";
    const facade = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId: provider, artifactBasename: "index.js" });
    const plugin = await registerSingleProviderPlugin(facade.default);
    const requests: Request[] = [];
    const fixture = vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init);
      requests.push(req);
      if (req.headers.get("x-api-key") !== key) {
        return new Response(null, { status: 403 });
      }
      if (req.method === "GET" && new URL(req.url).pathname === "/anthropic/v1/models") {
        return Response.json({ data: [{ id, reasoning: true }] });
      }
      if (req.method !== "POST" || new URL(req.url).pathname !== "/anthropic/v1/messages") {
        return new Response(null, { status: 404 });
      }
      return createAnthropicResponse([
        {
          type: "message_start",
          message: { id: "msg_sample", model: id, usage: { input_tokens: 2, output_tokens: 0 } },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    });
    vi.stubGlobal("fetch", fixture);
    vi.spyOn(getAiTransportHost(), "buildModelFetch").mockReturnValue(fixture);
    const result = await plugin.catalog?.run({
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: key }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    const route = result && "provider" in result ? result.provider : undefined;
    const row = route?.models.find((item) => item.id === id);
    if (!row || !row.contextWindow || route?.api !== "anthropic-messages") {
      throw new Error("Expected listed account model");
    }
    const model = attachModelProviderRuntimePluginHandle(
      {
        ...row,
        provider,
        api: route.api,
        baseUrl: route.baseUrl,
        contextWindow: row.contextWindow,
        input: row.input.filter((v) => v === "text" || v === "image"),
      },
      { provider, modelId: id, plugin },
    );
    const selection = resolveThinkingSelectionForModel({
      provider,
      model: id,
      level: requested,
      catalog: [model],
      agentRuntime: "openclaw",
      providerPolicySource: { providers: [{ provider: plugin }] },
    });
    const { providerThinkingLevel: level, agentCoreThinkingLevel } = prepareEmbeddedThinking(
      selection.level,
      model,
    );
    const agent = { streamFn: createAnthropicMessagesTransportStreamFn() };
    applyExtraParamsToAgent(agent, {}, provider, id, undefined, level, undefined, undefined, model);
    const response = await agent.streamFn(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
      {
        apiKey: key,
        maxTokens: 128,
        cacheRetention: "none",
        reasoning: resolveAgentReasoningOption(model, agentCoreThinkingLevel),
      },
    );
    expect(await response.result()).toMatchObject({
      provider,
      model: id,
      content: [{ type: "text", text: "hello" }],
      stopReason: "stop",
    });
    expect(requests).toHaveLength(2);
    const body = await requests[1]!.json();
    expect(body.model).toBe(id);
    if (requested === undefined) {
      expect(body).not.toHaveProperty("thinking");
      expect(body.max_tokens).toBe(128);
    } else {
      expect(body.thinking.type).toBe(requested === "off" ? "disabled" : "enabled");
    }
  },
);
