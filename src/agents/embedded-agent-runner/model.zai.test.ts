import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { materializeRuntimeConfig } from "../../config/materialize.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildManifestModelProviderConfig } from "../../plugin-sdk/provider-catalog-shared.js";
import { acquireBundledCapabilityRuntimeRegistry } from "../../plugins/bundled-capability-runtime.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { extractModelCompat } from "../../plugins/provider-model-compat.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { AuthStorage, ModelRegistry } from "../sessions/index.js";
import { resolveAgentToolSurfacePlan } from "../tool-surface-model-plan.js";
import { resolveModelAsync } from "./model.js";

const rootDir = fileURLToPath(new URL("../../../extensions/zai", import.meta.url));
const loaded = loadPluginManifest(rootDir);
if (!loaded.ok) {
  throw new Error(loaded.error);
}
const metadataSnapshot = createPluginMetadataSnapshotFixture({
  plugins: [{ ...loaded.manifest, rootDir }],
});
const catalog = expectDefined(loaded.manifest.modelCatalog?.providers?.zai, "Z.AI catalog");
const staticProvider = buildManifestModelProviderConfig({ providerId: "zai", catalog });
const generalEndpoint = "https://api.z.ai/api/paas/v4";
const config: OpenClawConfig = {
  plugins: { allow: ["zai"], entries: { zai: { enabled: true } } },
};
let captured: Awaited<ReturnType<typeof acquireBundledCapabilityRuntimeRegistry>>;

beforeAll(async () => {
  captured = await acquireBundledCapabilityRuntimeRegistry({
    pluginIds: ["zai"],
    config,
    preferBuiltPluginArtifacts: false,
    env: {
      ...process.env,
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../../extensions", import.meta.url)),
    },
  });
});
afterAll(() => captured?.release());

it.each([
  { baseUrl: generalEndpoint, modelBaseUrl: undefined },
  { baseUrl: "https://api.z.ai/api/coding/paas/v4", modelBaseUrl: undefined },
  { baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", modelBaseUrl: undefined },
  { baseUrl: "https://proxy.example.test/zai", modelBaseUrl: undefined },
  { baseUrl: generalEndpoint, modelBaseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
])("resolves retained Z.AI catalog models with $baseUrl / $modelBaseUrl", async (route) => {
  const { baseUrl } = route;
  const cfg: OpenClawConfig = {
    ...config,
    models: {
      providers: {
        zai: {
          api: "openai-completions",
          baseUrl,
          models: route.modelBaseUrl
            ? staticProvider.models.map((model) => ({ ...model, baseUrl: route.modelBaseUrl }))
            : [],
        },
      },
    },
  };
  await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      const authStorage = AuthStorage.inMemory({});
      const modelRegistry = ModelRegistry.fromCapturedSources(authStorage, "/unused/models.json", {
        modelsJsonContents: null,
        pluginCatalogs: [],
        pluginMetadataSnapshot: metadataSnapshot,
        staticProviderConfigs: { zai: staticProvider },
      });
      for (const modelId of ["glm-5.3", "glm-5.3-flash"]) {
        expect(modelRegistry.find("zai", modelId)?.baseUrl).toBe(generalEndpoint);
        const resolved = await resolveModelAsync("zai", modelId, "/unused-zai-agent", cfg, {
          authStorage,
          modelRegistry,
          skipAgentDiscovery: true,
          authProfileMode: "api_key",
        });
        expect(resolved.error).toBeUndefined();
        expect(resolved.model).toMatchObject({
          id: modelId,
          baseUrl: route.modelBaseUrl ?? baseUrl,
          api: "openai-completions",
          ...((route.modelBaseUrl ?? baseUrl) !== "https://proxy.example.test/zai"
            ? { compat: { codeMode: "preferred" } }
            : {}),
        });
        expect(modelRegistry.find("zai", modelId)?.baseUrl).toBe(generalEndpoint);
      }
    },
  );
});

it("preserves explicit compat.codeMode on saved Z.AI Coding Plan rows and keeps Tool Search active", async () => {
  const codingEndpoint = "https://api.z.ai/api/coding/paas/v4";
  const glm53Catalog = expectDefined(
    staticProvider.models.find((model) => model.id === "glm-5.3"),
    "Z.AI glm-5.3 catalog row",
  );
  const glm54Catalog = expectDefined(
    staticProvider.models.find((model) => model.id === "glm-5.4"),
    "Z.AI glm-5.4 catalog row",
  );
  const sourceCfg: OpenClawConfig = {
    ...config,
    models: {
      providers: {
        zai: {
          api: "openai-completions",
          baseUrl: codingEndpoint,
          models: [
            { ...glm53Catalog, compat: { codeMode: "capable" } },
            { ...glm54Catalog, compat: { codeMode: "capable" } },
          ],
        },
      },
    },
  };
  const cfgVariants = [
    ["source", sourceCfg] as const,
    [
      "materialized",
      materializeRuntimeConfig(sourceCfg, {
        manifestRegistry: metadataSnapshot.manifestRegistry,
      }),
    ] as const,
  ];
  await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      for (const [label, cfg] of cfgVariants) {
        const authStorage = AuthStorage.inMemory({});
        const modelRegistry = ModelRegistry.fromCapturedSources(
          authStorage,
          "/unused/models.json",
          {
            modelsJsonContents: null,
            pluginCatalogs: [],
            pluginMetadataSnapshot: metadataSnapshot,
            staticProviderConfigs: { zai: staticProvider },
          },
        );
        const resolved53 = await resolveModelAsync("zai", "glm-5.3", "/unused-zai-agent", cfg, {
          authStorage,
          modelRegistry,
          skipAgentDiscovery: true,
          authProfileMode: "api_key",
        });
        expect(resolved53.error, label).toBeUndefined();
        expect(resolved53.model, label).toMatchObject({
          id: "glm-5.3",
          baseUrl: codingEndpoint,
          api: "openai-completions",
        });
        expect(extractModelCompat(resolved53.model)?.codeMode, label).toBe("capable");
        const surface = resolveAgentToolSurfacePlan({
          config: cfg,
          model: resolved53.model,
          modelProvider: "zai",
          modelId: "glm-5.3",
          toolsEnabled: true,
          forceDirectMessageTool: false,
          isRawModelRun: false,
        });
        expect(surface, label).toMatchObject({
          codeModeControlsEnabled: false,
          toolSearchControlsEnabled: true,
        });

        // Also prove explicit codeMode wins even when models.json already cached the
        // Coding Plan row with catalog codeMode: "preferred".
        const cachedCodingRegistry = ModelRegistry.fromCapturedSources(
          authStorage,
          "/unused/models.json",
          {
            modelsJsonContents: JSON.stringify({
              providers: {
                zai: {
                  ...staticProvider,
                  baseUrl: codingEndpoint,
                  models: [glm53Catalog],
                },
              },
            }),
            pluginCatalogs: [],
            pluginMetadataSnapshot: metadataSnapshot,
            staticProviderConfigs: { zai: staticProvider },
          },
        );
        const resolved53Cached = await resolveModelAsync(
          "zai",
          "glm-5.3",
          "/unused-zai-agent",
          cfg,
          {
            authStorage,
            modelRegistry: cachedCodingRegistry,
            skipAgentDiscovery: true,
            authProfileMode: "api_key",
          },
        );
        expect(resolved53Cached.error, `${label}:cached`).toBeUndefined();
        expect(extractModelCompat(resolved53Cached.model)?.codeMode, `${label}:cached`).toBe(
          "capable",
        );

        // Authored codeMode stays intact while missing catalog compat fields still fill in.
        const resolved54 = await resolveModelAsync("zai", "glm-5.4", "/unused-zai-agent", cfg, {
          authStorage,
          modelRegistry,
          skipAgentDiscovery: true,
          authProfileMode: "api_key",
        });
        expect(resolved54.error, label).toBeUndefined();
        expect(extractModelCompat(resolved54.model), label).toMatchObject({
          codeMode: "capable",
          supportsReasoningEffort: true,
          supportedReasoningEfforts: ["medium", "high", "max"],
          defaultThinkingLevel: "max",
        });
      }
    },
  );
});
