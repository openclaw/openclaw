import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildManifestModelProviderConfig } from "../../plugin-sdk/provider-catalog-shared.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { isProviderCatalogSourceAllowed } from "../../plugins/provider-config-owner.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import {
  prepareModelRunCapabilities,
  resolvePreparedModelThinkingCompat,
} from "../model-catalog-lookup.js";
import { overlayCatalogMetadata } from "../model-catalog-metadata.js";
import { loadManifestModelCatalog } from "../model-catalog.js";
import { AuthStorage, ModelRegistry } from "../sessions/index.js";
import { resolveModelAsync } from "./model.js";

const pluginIds = ["moonshot", "zai", "xiaomi", "qwen", "stepfun"] as const;

function loadRegionalManifest(pluginId: (typeof pluginIds)[number]) {
  const rootDir = fileURLToPath(new URL(`../../../extensions/${pluginId}`, import.meta.url));
  const loaded = loadPluginManifest(rootDir);
  if (!loaded.ok) {
    throw new Error(`Failed to load ${pluginId} manifest: ${loaded.error}`);
  }
  return Object.assign({}, loaded.manifest, { rootDir });
}

const loadedManifests = pluginIds.map(loadRegionalManifest);

const metadataSnapshot = createPluginMetadataSnapshotFixture({ plugins: loadedManifests });

function buildStaticProviderConfigs() {
  const configs: Record<string, ReturnType<typeof buildManifestModelProviderConfig>> = {};
  for (const manifest of loadedManifests) {
    for (const [providerId, catalog] of Object.entries(manifest.modelCatalog?.providers ?? {})) {
      configs[providerId] = buildManifestModelProviderConfig({ providerId, catalog });
    }
  }
  return configs;
}

const staticProviderConfigs = buildStaticProviderConfigs();

async function resolveWithRegionalConfig(params: {
  provider: string;
  modelId: string;
  baseUrl: string;
  api?: "openai-completions" | "openai-responses";
  explicitModel?: boolean;
}) {
  const api = params.api ?? "openai-completions";
  const staticProvider = expectDefined(
    staticProviderConfigs[params.provider],
    `static provider ${params.provider}`,
  );
  const staticModel = staticProvider.models.find((m) => m.id === params.modelId);
  const cfg: OpenClawConfig = {
    models: {
      providers: {
        [params.provider]: {
          api,
          baseUrl: params.baseUrl,
          models:
            params.explicitModel && staticModel
              ? [
                  {
                    id: staticModel.id,
                    name: staticModel.name,
                    reasoning: staticModel.reasoning,
                    input: staticModel.input,
                    cost: staticModel.cost,
                    contextWindow: staticModel.contextWindow,
                    maxTokens: staticModel.maxTokens,
                  },
                ]
              : [],
        },
      },
    },
  };
  return await withPluginRuntimeGenerationScope({ metadataSnapshot }, async () => {
    const authStorage = AuthStorage.inMemory({});
    const modelRegistry = ModelRegistry.fromCapturedSources(authStorage, "/unused/models.json", {
      modelsJsonContents: null,
      pluginCatalogs: [],
      pluginMetadataSnapshot: metadataSnapshot,
      staticProviderConfigs,
    });
    return await resolveModelAsync(params.provider, params.modelId, "/unused-agent", cfg, {
      authStorage,
      modelRegistry,
      skipAgentDiscovery: true,
      skipProviderRuntimeHooks: true,
      authProfileMode: "api_key",
    });
  });
}

describe("regional native catalog endpoints", () => {
  it.each([
    {
      name: "Moonshot CN (kimi-k3)",
      provider: "moonshot",
      modelId: "kimi-k3",
      baseUrl: "https://api.moonshot.cn/v1",
      expectedCompat: {
        codeMode: "preferred",
        defaultThinkingLevel: "max",
        thinkingRequired: true,
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["max"],
        requiresReasoningContentOnAssistantMessages: true,
      },
    },
    {
      name: "Moonshot CN (kimi-k3.1-pro)",
      provider: "moonshot",
      modelId: "kimi-k3.1-pro",
      baseUrl: "https://api.moonshot.cn/v1",
      expectedCompat: {
        requiresReasoningContentOnAssistantMessages: true,
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["max"],
        defaultThinkingLevel: "max",
        thinkingRequired: true,
      },
    },
    {
      name: "Z.AI Coding Plan Global (glm-5.4)",
      provider: "zai",
      modelId: "glm-5.4",
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
      expectedCompat: {
        codeMode: "preferred",
        defaultThinkingLevel: "max",
        supportedReasoningEfforts: ["medium", "high", "max"],
      },
    },
    {
      name: "Z.AI Coding Plan CN (glm-5.3-flash)",
      provider: "zai",
      modelId: "glm-5.3-flash",
      baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
      expectedCompat: { codeMode: "preferred" },
    },
    {
      name: "Z.AI General CN (glm-5.3)",
      provider: "zai",
      modelId: "glm-5.3",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      expectedCompat: { codeMode: "preferred" },
    },
    {
      name: "Xiaomi Token Plan CN (mimo-v2.6-pro)",
      provider: "xiaomi-token-plan",
      modelId: "mimo-v2.6-pro",
      baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
      expectedCompat: { codeMode: "preferred" },
    },
    {
      name: "Xiaomi Token Plan AMS (mimo-v2.6-flash)",
      provider: "xiaomi-token-plan",
      modelId: "mimo-v2.6-flash",
      baseUrl: "https://token-plan-ams.xiaomimimo.com/v1",
      expectedCompat: { codeMode: "preferred" },
    },
    {
      name: "Qwen Coding Plan CN (qwen3.6-plus)",
      provider: "qwen",
      modelId: "qwen3.6-plus",
      baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
      expectedCompat: undefined,
    },
    {
      name: "Qwen Standard Global (qwen3.8-max)",
      provider: "qwen",
      modelId: "qwen3.8-max",
      baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      expectedCompat: {
        codeMode: "capable",
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["low", "medium", "xhigh"],
      },
    },
    {
      name: "Qwen Standard CN (qwen3.8-max)",
      provider: "qwen",
      modelId: "qwen3.8-max",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      expectedCompat: {
        codeMode: "capable",
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["low", "medium", "xhigh"],
      },
    },
    {
      name: "Qwen Token Plan CN (qwen3.8-max)",
      provider: "qwen-token-plan",
      modelId: "qwen3.8-max",
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      expectedCompat: {
        codeMode: "capable",
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["low", "medium", "xhigh"],
      },
    },
    {
      name: "StepFun Standard CN (step-3.7-flash)",
      provider: "stepfun",
      modelId: "step-3.7-flash",
      baseUrl: "https://api.stepfun.com/v1",
      expectedCompat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsUsageInStreaming: false,
        supportsStrictMode: false,
        maxTokensField: "max_tokens",
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
    },
    {
      name: "StepFun Step Plan CN (step-3.7-flash)",
      provider: "stepfun-plan",
      modelId: "step-3.7-flash",
      baseUrl: "https://api.stepfun.com/step_plan/v1",
      expectedCompat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsUsageInStreaming: false,
        supportsStrictMode: false,
        maxTokensField: "max_tokens",
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
    },
  ])(
    "resolves connection-only $name and preserves catalog compat",
    async ({ provider, modelId, baseUrl, expectedCompat }) => {
      const resolved = await resolveWithRegionalConfig({ provider, modelId, baseUrl });
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        provider,
        id: modelId,
        api: "openai-completions",
        baseUrl,
      });
      if (expectedCompat) {
        expect(resolved.model?.compat).toMatchObject(expectedCompat);
      }
    },
  );

  it("preserves catalog compat on explicit regional model rows too", async () => {
    const resolved = await resolveWithRegionalConfig({
      provider: "moonshot",
      modelId: "kimi-k3",
      baseUrl: "https://api.moonshot.cn/v1",
      explicitModel: true,
    });
    expect(resolved.error).toBeUndefined();
    expect(resolved.model?.baseUrl).toBe("https://api.moonshot.cn/v1");
    expect(resolved.model?.compat).toMatchObject({
      codeMode: "preferred",
      defaultThinkingLevel: "max",
      thinkingRequired: true,
    });
  });

  it("keeps protocol, userinfo, cross-provider, and custom proxy boundaries strict", async () => {
    const wrongApi = await resolveWithRegionalConfig({
      provider: "moonshot",
      modelId: "kimi-k3",
      baseUrl: "https://api.moonshot.cn/v1",
      api: "openai-responses",
    });
    expect(wrongApi.model).toBeUndefined();
    expect(wrongApi.error).toContain("Unknown model");

    const userinfo = await resolveWithRegionalConfig({
      provider: "moonshot",
      modelId: "kimi-k3",
      baseUrl: "https://user@api.moonshot.cn/v1",
      explicitModel: true,
    });
    expect(userinfo.model?.compat).not.toHaveProperty("codeMode");
    expect(userinfo.model?.compat).not.toHaveProperty("defaultThinkingLevel");
    expect(userinfo.model?.compat).not.toHaveProperty("thinkingRequired");

    const customProxy = await resolveWithRegionalConfig({
      provider: "moonshot",
      modelId: "kimi-k3",
      baseUrl: "https://proxy.example.test/v1",
    });
    expect(customProxy.error).toBeUndefined();
    expect(customProxy.model?.baseUrl).toBe("https://proxy.example.test/v1");
    expect(customProxy.model?.compat).not.toHaveProperty("codeMode");
    expect(customProxy.model?.compat).not.toHaveProperty("defaultThinkingLevel");
    expect(customProxy.model?.compat).not.toHaveProperty("thinkingRequired");

    // Xiaomi PAYG must never borrow xiaomi-token-plan's regional alternateBaseUrls.
    const crossProvider = await resolveWithRegionalConfig({
      provider: "xiaomi",
      modelId: "mimo-v2.6-pro",
      baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    });
    expect(crossProvider.model).toBeUndefined();
    expect(crossProvider.error).toContain("Unknown model");

    // Qwen Coding Plan suppression still blocks qwen3.8-max on coding.dashscope.aliyuncs.com.
    const suppressed = await resolveWithRegionalConfig({
      provider: "qwen",
      modelId: "qwen3.8-max",
      baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
    });
    expect(suppressed.model).toBeUndefined();
    expect(suppressed.error).toContain("not supported on the Qwen Coding Plan endpoint");
  });

  it("retains catalog metadata across regional overlays and StepFun CN catalog source checks", () => {
    const manifestCatalog = loadManifestModelCatalog({ config: {}, metadataSnapshot });
    const kimi = expectDefined(
      manifestCatalog.find((entry) => entry.provider === "moonshot" && entry.id === "kimi-k3"),
      "moonshot/kimi-k3 manifest catalog entry",
    );
    const cnOverlay = overlayCatalogMetadata(
      kimi,
      {
        provider: "moonshot",
        id: "kimi-k3",
        name: "Kimi K3",
        api: "openai-completions",
        baseUrl: "https://api.moonshot.cn/v1",
      },
      { preserveBaseCompat: true },
    );
    expect(cnOverlay.baseUrl).toBe("https://api.moonshot.cn/v1");
    expect(cnOverlay.primaryBaseUrl).toBe("https://api.moonshot.ai/v1");
    expect(cnOverlay.input).toEqual(["text", "image", "video"]);
    expect(cnOverlay.compat).toMatchObject({
      codeMode: "preferred",
      defaultThinkingLevel: "max",
    });

    // Repeated regional overlays (primary A -> alternate B -> B / C / omitted / primary A / proxy)
    // must keep canonical-primary provenance so explicit alternate-route compat overrides survive.
    const zaiGlm53 = expectDefined(
      manifestCatalog.find((entry) => entry.provider === "zai" && entry.id === "glm-5.3"),
      "zai/glm-5.3 manifest catalog entry",
    );
    const zaiCodingOverlay1 = overlayCatalogMetadata(
      zaiGlm53,
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM-5.3",
        api: "openai-completions",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
      },
      { preserveBaseCompat: true },
    );
    expect(zaiCodingOverlay1.baseUrl).toBe("https://api.z.ai/api/coding/paas/v4");
    expect(zaiCodingOverlay1.primaryBaseUrl).toBe("https://api.z.ai/api/paas/v4");
    expect(zaiCodingOverlay1.compat).toEqual({ codeMode: "preferred" });

    const zaiCodingOverlay2 = overlayCatalogMetadata(
      zaiCodingOverlay1,
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM-5.3",
        api: "openai-completions",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
        compat: { codeMode: "capable" },
      },
      { preserveBaseCompat: true },
    );
    expect(zaiCodingOverlay2.baseUrl).toBe("https://api.z.ai/api/coding/paas/v4");
    expect(zaiCodingOverlay2.primaryBaseUrl).toBe("https://api.z.ai/api/paas/v4");
    expect(zaiCodingOverlay2.compat).toEqual({ codeMode: "capable" });

    const zaiCodingOverlayOmittedUrl = overlayCatalogMetadata(
      zaiCodingOverlay1,
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM-5.3",
        compat: { codeMode: "capable" },
      },
      { preserveBaseCompat: true },
    );
    expect(zaiCodingOverlayOmittedUrl.compat).toEqual({ codeMode: "capable" });

    const zaiBigmodelCodingOverlay = overlayCatalogMetadata(
      zaiCodingOverlay1,
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM-5.3",
        api: "openai-completions",
        baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
        compat: { codeMode: "capable" },
      },
      { preserveBaseCompat: true },
    );
    expect(zaiBigmodelCodingOverlay.primaryBaseUrl).toBe("https://api.z.ai/api/paas/v4");
    expect(zaiBigmodelCodingOverlay.compat).toEqual({ codeMode: "capable" });

    // Returning to the canonical primary endpoint reclaims catalog-owned compat.
    const zaiBackToPrimary = overlayCatalogMetadata(
      zaiCodingOverlay1,
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM-5.3",
        api: "openai-completions",
        baseUrl: "https://api.z.ai/api/paas/v4",
        compat: { codeMode: "capable" },
      },
      { preserveBaseCompat: true },
    );
    expect(zaiBackToPrimary.compat).toEqual({ codeMode: "preferred" });

    // Moving to a custom proxy drops primary/alternate route provenance completely.
    const zaiProxyOverlay = overlayCatalogMetadata(
      zaiCodingOverlay1,
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM-5.3",
        api: "openai-completions",
        baseUrl: "https://proxy.example.test/zai",
        compat: { codeMode: "capable" },
      },
      { preserveBaseCompat: true },
    );
    expect(zaiProxyOverlay.primaryBaseUrl).toBeUndefined();
    expect(zaiProxyOverlay.alternateBaseUrls).toBeUndefined();
    expect(zaiProxyOverlay.compat).toEqual({ codeMode: "capable" });

    const prepared = prepareModelRunCapabilities(
      [manifestCatalog, []],
      ["moonshot", "kimi-k3", "openclaw"],
    );
    expect(
      resolvePreparedModelThinkingCompat({
        capability: prepared.modelThinkingCapability,
        model: {
          provider: "moonshot",
          id: "kimi-k3",
          api: "openai-completions",
          baseUrl: "https://api.moonshot.cn/v1",
        },
        agentRuntime: "openclaw",
      }),
    ).toEqual({ supportedReasoningEfforts: ["max"] });
    expect(
      resolvePreparedModelThinkingCompat({
        capability: prepared.modelThinkingCapability,
        model: {
          provider: "moonshot",
          id: "kimi-k3",
          api: "openai-completions",
          baseUrl: "https://proxy.example.test/v1",
        },
        agentRuntime: "openclaw",
      }),
    ).toBeUndefined();

    const stepfunManifest = expectDefined(
      loadedManifests.find((m) => m.id === "stepfun"),
      "stepfun manifest",
    );
    expect(
      isProviderCatalogSourceAllowed({
        provider: "stepfun",
        config: {
          models: { providers: { stepfun: { baseUrl: "https://api.stepfun.com/v1", models: [] } } },
        },
        plugin: stepfunManifest,
      }),
    ).toBe(true);
    expect(
      isProviderCatalogSourceAllowed({
        provider: "stepfun",
        config: {
          models: { providers: { stepfun: { baseUrl: "https://evil.example/v1", models: [] } } },
        },
        plugin: stepfunManifest,
      }),
    ).toBe(false);
  });
});
