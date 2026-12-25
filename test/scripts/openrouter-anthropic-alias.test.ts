import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
} from "../../src/agents/embedded-agent-runner/model.inline-provider.js";
import { findModelInCatalog } from "../../src/agents/model-catalog-lookup.js";
import { buildPreparedModelCatalogSnapshot } from "../../src/agents/model-catalog.js";
import { resolveModelRefWithConfiguredAliases } from "../../src/agents/model-selection-shared.js";
import { resolveProviderRequestCapabilities } from "../../src/agents/provider-attribution.js";
import { completionChunk } from "../../src/agents/simple-completion.test-support.js";
import { createZeroUsageFixture } from "../../src/agents/test-helpers/usage-fixtures.js";
import { createPreparedGatewayModelCatalog } from "../../src/gateway/server-model-catalog-view.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { createPluginMetadataSnapshotFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import {
  normalizePluginDiscoveryResult,
  runProviderCatalog,
} from "../../src/plugins/provider-discovery.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

const discover = vi.hoisted(() => vi.fn<LiveModelCatalogFetchGuard>());
vi.mock("../../src/plugin-sdk/ssrf-runtime.js", async (original) => ({
  ...(await original<typeof import("../../src/plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard: discover,
}));

afterEach(() => {
  discover.mockReset();
  clearLiveCatalogCacheForTests();
});

const canonical = "https://openrouter.ai/api/v1";
const id = "~anthropic/claude-opus-latest";

it.each([
  [canonical, canonical, true, true],
  ["https://openrouter.ai/v1/", canonical, true, true],
  ["https://openrouter.ai/other", "https://openrouter.ai/other", false, true],
  ["https://proxy.example.invalid/v1", "https://proxy.example.invalid/v1", false, false],
] as const)("prepares the discovered alias through %s", async (baseUrl, endpoint, strip, cache) => {
  const entry = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: "openrouter", artifactBasename: "index.js" });
  const provider = await registerSingleProviderPlugin(entry.default);
  const config = {
    models: { providers: { openrouter: { baseUrl, models: [] } } },
    agents: {
      defaults: {
        models: {
          [`openrouter/openrouter/${id}`]: { alias: "desk" },
        },
      },
    },
  };
  discover.mockResolvedValueOnce({
    response: Response.json({
      data: [
        {
          id,
          architecture: { modality: "text->text" },
          supported_parameters: ["reasoning", "tools"],
          context_length: 65432,
        },
      ],
    }),
    finalUrl: `${endpoint}/models`,
    release: async () => {},
  });
  const result = await runProviderCatalog({
    provider,
    config,
    env: {},
    resolveProviderApiKey: () => ({ apiKey: "synthetic" }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
  expect(discover).toHaveBeenCalledOnce();
  expect(discover.mock.calls[0]?.[0].url).toBe(`${endpoint}/models`);
  const configs = normalizePluginDiscoveryResult({ provider, result });
  const cfg = configs.openrouter;
  assert(cfg);
  const models = buildInlineProviderModels(configs).map((row) =>
    completeInlineProviderModel(row, cfg),
  );
  const snapshot = await buildPreparedModelCatalogSnapshot({
    config,
    models,
    agentDir: "unused:catalog",
    authCredentials: {},
    readOnly: true,
    metadataSnapshot: createPluginMetadataSnapshotFixture(),
    providerOutcomes: result?.outcomes,
  });
  const catalog = createPreparedGatewayModelCatalog(snapshot);
  const selected = resolveModelRefWithConfiguredAliases({
    cfg: config,
    raw: "openrouter/desk",
    defaultProvider: "openai",
    allowPluginNormalization: false,
    allowManifestNormalization: false,
  });
  assert(selected);
  expect(selected.ref).toEqual({ provider: "openrouter", model: id });
  const row = findModelInCatalog(catalog.entries, selected.ref.provider, selected.ref.model);
  assert(row);
  expect(row).toMatchObject({ baseUrl: endpoint, contextWindow: 65432, reasoning: true });
  const model = findModelInCatalog(models, row.provider, row.id);
  assert(model);
  const requests: Request[] = [];
  const host = createAiTransportHost({
    resolveProviderRequestCapabilities,
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(completionChunk("OK", id), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const send = provider.wrapStreamFn?.({
    provider: row.provider,
    modelId: row.id,
    model,
    thinkingLevel: "high",
    streamFn: createOpenAICompletionsTransportStreamFn(),
  });
  assert(send);
  await runWithAiTransportHost(host, async () => {
    const stream = await send(
      model,
      {
        messages: [
          { role: "user", content: "Continue.", timestamp: 1 },
          {
            role: "assistant",
            content: [{ type: "text", text: "{" }],
            provider: row.provider,
            model: id,
            api: model.api,
            usage: createZeroUsageFixture(),
            stopReason: "stop",
            timestamp: 2,
          },
        ],
      },
      { apiKey: "synthetic", reasoning: "high", cacheRetention: "short" },
    );
    expect((await stream.result()).stopReason).toBe("stop");
  });
  expect(requests).toHaveLength(1);
  const [request] = requests;
  assert(request);
  expect(request.url).toBe(`${endpoint}/chat/completions`);
  expect(request.method).toBe("POST");
  const body: unknown = await request.json();
  expect(body).toMatchObject({
    model: id,
    reasoning: { effort: "high" },
    messages: [{ role: "user" }, ...(strip ? [] : [{ role: "assistant" }])],
  });
  if (cache) {
    expect(body).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          content: expect.arrayContaining([
            expect.objectContaining({ cache_control: { type: "ephemeral" } }),
          ]),
        }),
      ]),
    });
  } else {
    expect(JSON.stringify(body)).not.toContain('"cache_control"');
  }
  expect(body).not.toHaveProperty("reasoning_effort");
});
