import { fileURLToPath } from "node:url";
import { createApiRegistry, createNodeLlmRuntime } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { afterAll, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clampThinkingLevel, resolveOpenAIRequestReasoning } from "../../plugin-sdk/llm.js";
import { buildOpenAICompatibleLiveModels } from "../../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { buildManifestModelProviderConfig } from "../../plugin-sdk/provider-catalog-shared.js";
import { acquireBundledCapabilityRuntimeRegistry } from "../../plugins/bundled-capability-runtime.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { discoverModelsAsync } from "../agent-model-discovery.js";
import { resolveEnvApiKey } from "../model-auth-env.js";
import { resolveBuiltInModelSuppressionFromManifest } from "../model-suppression.js";
import { createEmptyAgentDiscoveryStores, resolveModelAsync } from "./model.js";

const rootDir = fileURLToPath(new URL("../../../extensions/qwen", import.meta.url));
const loaded = loadPluginManifest(rootDir);
if (!loaded.ok) {
  throw new Error(loaded.error);
}
let metadataSnapshot: ReturnType<typeof createPluginMetadataSnapshotFixture>;

beforeEach(() => {
  metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ ...loaded.manifest, rootDir }],
  });
});

function configuredQwen(modelId: string, baseUrl: string): OpenClawConfig {
  const models = [
    {
      id: modelId,
      name: modelId,
      reasoning: false,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262_144,
      maxTokens: 4096,
    },
  ];
  return { models: { providers: { qwen: { baseUrl, api: "openai-completions", models } } } };
}

function resolveQwen(modelId: string, cfg: OpenClawConfig = {}) {
  return withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
    resolveModelAsync("qwen", modelId, "/unused-qwen-agent", cfg, {
      ...createEmptyAgentDiscoveryStores(),
      skipAgentDiscovery: true,
      skipProviderRuntimeHooks: true,
      authProfileMode: "api_key",
      allowBundledStaticCatalogFallback: true,
    }),
  );
}

describe("Qwen Token Plan configured model resolution", () => {
  const provider = "qwen-token-plan";
  const agentDir = "/unused-qwen-agent";
  const route = buildManifestModelProviderConfig({
    providerId: provider,
    catalog: loaded.manifest.modelCatalog?.providers?.[provider],
  });
  const config: OpenClawConfig = {
    plugins: { allow: ["qwen"], entries: { qwen: { enabled: true } } },
  };
  let captured: Awaited<ReturnType<typeof acquireBundledCapabilityRuntimeRegistry>>;

  beforeAll(async () => {
    captured = await acquireBundledCapabilityRuntimeRegistry({
      pluginIds: ["qwen"],
      config,
      preferBuiltPluginArtifacts: false,
      env: {
        ...process.env,
        OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(
          new URL("../../../extensions", import.meta.url),
        ),
      },
    });
  });
  afterAll(() => captured?.release());

  it.each([
    { id: "deepseek-v4-pro", xhigh: "max", max: "max" },
    { id: "glm-5", xhigh: "xhigh", max: null },
    { id: "glm-5.1", xhigh: "xhigh", max: null },
    { id: "glm-5.2", xhigh: "xhigh", max: "max" },
  ] as const)("respects $id caps without changing discovery", async ({ id, xhigh, max }) => {
    await withPluginRuntimeGenerationScope(
      { metadataSnapshot, pluginRegistry: captured.registry },
      async () => {
        const [listed] = buildOpenAICompatibleLiveModels([{ id, reasoning: true }], route);
        assert(listed);
        const { authStorage } = createEmptyAgentDiscoveryStores();
        const modelRegistry = await discoverModelsAsync(authStorage, agentDir, {
          config,
          modelsJsonContents: null,
          pluginCatalogs: [],
          pluginMetadataSnapshot: metadataSnapshot,
          staticProviderConfigs: { [provider]: { ...route, models: [listed] } },
        });
        const discovered = modelRegistry.find(provider, id);
        assert(discovered);
        expect(discovered.thinkingLevelMap).toBeUndefined();
        expect(clampThinkingLevel(discovered, "max")).toBe("high");

        for (const capped of [false, true, false]) {
          const row = capped ? { ...listed, thinkingLevelMap: { max: null } } : listed;
          const result = await resolveModelAsync(
            provider,
            id,
            agentDir,
            { ...config, models: { providers: { [provider]: { ...route, models: [row] } } } },
            { authStorage, modelRegistry, skipAgentDiscovery: true, authProfileMode: "api_key" },
          );
          const { model } = result;
          assert(model, result.error);
          expect(model).toMatchObject({
            provider,
            id,
            api: "openai-completions",
            baseUrl: route.baseUrl,
          });
          expect(model.thinkingLevelMap).toStrictEqual(capped ? { max: null } : { xhigh, max });
          const admittedMax = clampThinkingLevel(model, "max");
          const admittedXhigh = clampThinkingLevel(model, "xhigh");
          expect(admittedMax).toBe(capped ? "high" : (max ?? "xhigh"));
          expect(admittedXhigh).toBe(capped ? "high" : "xhigh");
          expect(resolveOpenAIRequestReasoning(model, admittedMax).effort).toBe(admittedMax);
          expect(resolveOpenAIRequestReasoning(model, admittedXhigh).effort).toBe(
            capped ? "high" : xhigh,
          );
          expect(modelRegistry.find(provider, id)).toBe(discovered);
          expect(discovered.thinkingLevelMap).toBeUndefined();
        }
      },
    );
  });
});

describe("Qwen static fallback routing", () => {
  it.each([
    ["key only", undefined],
    ["China Coding Plan", "https://coding.dashscope.aliyuncs.com/v1"],
    ["Global Standard", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"],
    ["China Standard", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  ])("sends %s requests to the selected endpoint", async (_name, baseUrl) => {
    const endpoint = baseUrl ?? "https://coding-intl.dashscope.aliyuncs.com/v1";
    const cfg = baseUrl ? configuredQwen("qwen3.5-plus", baseUrl) : {};
    const resolved = await resolveQwen("qwen3.5-plus", cfg);
    expect(resolved.error).toBeUndefined();
    if (!resolved.model) {
      throw new Error(resolved.error);
    }
    expect(resolved.model).toMatchObject({ api: "openai-completions", baseUrl: endpoint });
    const requests: Request[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return new Response(
        'data: {"id":"fixture","object":"chat.completion.chunk","created":0,"model":"qwen3.5-plus","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const registry = createApiRegistry();
    registerBuiltInApiProviders(registry);
    const runtime = createNodeLlmRuntime(registry, { buildModelFetch: () => fetch });
    const auth = withPluginRuntimeGenerationScope({ metadataSnapshot }, () =>
      resolveEnvApiKey("qwen", { MODELSTUDIO_API_KEY: "synthetic-qwen-key" }),
    );
    expect(auth?.source).toBe("env: MODELSTUDIO_API_KEY");
    const result = await runtime
      .stream(
        resolved.model,
        { messages: [{ role: "user", content: "Reply with exactly: ok", timestamp: 1 }] },
        { apiKey: auth?.apiKey },
      )
      .result();
    expect([result.errorMessage, result.stopReason]).toEqual([undefined, "stop"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${endpoint}/chat/completions`);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer synthetic-qwen-key");
    expect(await requests[0]?.json()).toMatchObject({ model: "qwen3.5-plus" });
  });

  it.each([
    "https://coding.dashscope.aliyuncs.com/v1",
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
  ])("resolves catalog models after connection-only setup on %s", async (baseUrl) => {
    const resolved = await resolveQwen("qwen3.6-plus", {
      models: { providers: { qwen: { baseUrl, api: "openai-completions", models: [] } } },
    });
    expect(resolved.error).toBeUndefined();
    expect(resolved.model).toMatchObject({ api: "openai-completions", baseUrl });
  });

  it.each([
    { baseUrl: undefined, supported: false },
    { baseUrl: "https://coding.dashscope.aliyuncs.com/v1", supported: false },
    { baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", supported: true },
    { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", supported: true },
  ])("checks qwen3.8-max support against $baseUrl", async ({ baseUrl, supported }) => {
    const suppression = resolveBuiltInModelSuppressionFromManifest({
      provider: "qwen",
      id: "qwen3.8-max",
      baseUrl,
      metadataSnapshot,
    });
    expect(suppression?.suppress ?? false).toBe(!supported);
    if (!baseUrl) {
      const resolved = await resolveQwen("qwen3.8-max");
      expect(resolved.error).toContain("not supported on the Qwen Coding Plan endpoint");
    }
  });
});
