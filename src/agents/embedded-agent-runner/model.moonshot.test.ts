import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildManifestModelProviderConfig } from "../../plugin-sdk/provider-catalog-shared.js";
import { acquireBundledCapabilityRuntimeRegistry } from "../../plugins/bundled-capability-runtime.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { resolveProviderModelRoutes } from "../../plugins/provider-model-routes.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { projectModelCatalogEntryForRoute } from "../model-catalog-route.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import { projectProviderModelRouteConfig } from "../provider-model-route.js";
import { AuthStorage, ModelRegistry } from "../sessions/index.js";
import { resolveModelAsync } from "./model.js";

const rootDir = fileURLToPath(new URL("../../../extensions/moonshot", import.meta.url));
const loaded = loadPluginManifest(rootDir);
if (!loaded.ok) {
  throw new Error(loaded.error);
}
const metadataSnapshot = createPluginMetadataSnapshotFixture({
  plugins: [{ ...loaded.manifest, rootDir }],
});
const catalog = expectDefined(
  loaded.manifest.modelCatalog?.providers?.moonshot,
  "Moonshot catalog",
);
const staticProvider = buildManifestModelProviderConfig({ providerId: "moonshot", catalog });
const globalEndpoint = staticProvider.baseUrl;
const cnEndpoint = "https://api.moonshot.cn/v1";
const defaultModelId = expectDefined(catalog.defaultModel, "Moonshot default model");
const basePluginConfig: OpenClawConfig = {
  plugins: { allow: ["moonshot"], entries: { moonshot: { enabled: true } } },
};

let captured: Awaited<ReturnType<typeof acquireBundledCapabilityRuntimeRegistry>>;

beforeAll(async () => {
  captured = await acquireBundledCapabilityRuntimeRegistry({
    pluginIds: ["moonshot"],
    config: basePluginConfig,
    preferBuiltPluginArtifacts: false,
    env: {
      ...process.env,
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../../extensions", import.meta.url)),
    },
  });
});

afterAll(() => captured?.release());

async function resolveMoonshotModel(modelId: string, cfg: OpenClawConfig) {
  return await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      const authStorage = AuthStorage.inMemory({});
      const modelRegistry = ModelRegistry.fromCapturedSources(authStorage, "/unused/models.json", {
        modelsJsonContents: null,
        pluginCatalogs: [],
        pluginMetadataSnapshot: metadataSnapshot,
        staticProviderConfigs: { moonshot: staticProvider },
      });
      return await resolveModelAsync("moonshot", modelId, "/unused-moonshot-agent", cfg, {
        authStorage,
        modelRegistry,
        skipAgentDiscovery: true,
        authProfileMode: "api_key",
      });
    },
  );
}

describe("Moonshot regional route resolution", () => {
  it("resolves v2026.12.3-shaped merge-mode CN config for both reported Kimi models", async () => {
    const cfg: OpenClawConfig = {
      ...basePluginConfig,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: cnEndpoint,
            api: "openai-completions",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          model: { primary: `moonshot/${defaultModelId}` },
        },
      },
    };

    for (const modelId of [defaultModelId, "kimi-k3.1-pro"]) {
      const bundledRow = expectDefined(
        staticProvider.models.find((row) => row.id === modelId),
        `bundled ${modelId} row`,
      );
      const resolved = await resolveMoonshotModel(modelId, cfg);
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: modelId,
        provider: "moonshot",
        api: "openai-completions",
        baseUrl: cnEndpoint,
      });
      expect(resolved.model?.input).toEqual(expect.arrayContaining(["text", "image", "video"]));
      expect(resolved.model?.compat).toMatchObject(
        expectDefined(bundledRow.compat, `bundled ${modelId} compat`),
      );
    }
  });

  it.each([
    {
      label: "global .ai endpoint",
      baseUrl: globalEndpoint,
      expectedBaseUrl: globalEndpoint,
      expectNativeCompat: true,
    },
    {
      label: "CN endpoint with trailing slash",
      baseUrl: `${cnEndpoint}/`,
      expectedBaseUrl: cnEndpoint,
      expectNativeCompat: true,
    },
    {
      label: "custom proxy endpoint",
      baseUrl: "https://proxy.example.test/moonshot/v1",
      expectedBaseUrl: "https://proxy.example.test/moonshot/v1",
      expectNativeCompat: false,
    },
  ])(
    "resolves bundled Kimi models on $label with empty models[]",
    async ({ baseUrl, expectedBaseUrl, expectNativeCompat }) => {
      const bundledDefault = expectDefined(
        staticProvider.models.find((row) => row.id === defaultModelId),
        "bundled default row",
      );
      const cfg: OpenClawConfig = {
        ...basePluginConfig,
        models: {
          mode: "merge",
          providers: {
            moonshot: {
              baseUrl,
              api: "openai-completions",
              models: [],
            },
          },
        },
      };
      const resolved = await resolveMoonshotModel(defaultModelId, cfg);
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: defaultModelId,
        provider: "moonshot",
        api: "openai-completions",
        baseUrl: expectedBaseUrl,
      });
      if (expectNativeCompat) {
        expect(resolved.model?.compat).toMatchObject(
          expectDefined(bundledDefault.compat, "bundled default compat"),
        );
      } else {
        expect(resolved.model?.compat).not.toHaveProperty("codeMode");
        expect(resolved.model?.compat).not.toHaveProperty("defaultThinkingLevel");
        expect(resolved.model?.compat).not.toHaveProperty("supportsReasoningEffort");
      }
    },
  );

  it("keeps incompatible CN APIs rejected even through auth-route projection", async () => {
    const cfg: OpenClawConfig = {
      ...basePluginConfig,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: cnEndpoint,
            api: "openai-responses",
            models: [],
          },
        },
      },
    };
    const projectedConfig = await withPluginRuntimeGenerationScope(
      { metadataSnapshot, pluginRegistry: captured.registry },
      async () => {
        const routeResolution = resolveProviderModelRoutes({
          provider: "moonshot",
          modelId: defaultModelId,
          config: cfg,
        });
        expect(routeResolution).toBeNull();
        return routeResolution?.kind === "routes"
          ? projectProviderModelRouteConfig({
              provider: "moonshot",
              config: cfg,
              route: routeResolution.routes[0],
            })
          : cfg;
      },
    );
    expect(projectedConfig.models?.providers?.moonshot?.api).toBe("openai-responses");
    const resolved = await resolveMoonshotModel(defaultModelId, projectedConfig);
    expect(resolved.model).toBeUndefined();
    expect(resolved.error).toContain(`Unknown model: moonshot/${defaultModelId}`);
  });

  it("preserves bundled Kimi capabilities when projecting a catalog entry onto the CN route", async () => {
    const bundledK3 = expectDefined(
      staticProvider.models.find((row) => row.id === defaultModelId),
      "bundled kimi-k3 row",
    );
    const bundledEntry: ModelCatalogEntry = {
      provider: "moonshot",
      id: bundledK3.id,
      name: bundledK3.name,
      api: "openai-completions",
      baseUrl: globalEndpoint,
      input: bundledK3.input,
      contextWindow: bundledK3.contextWindow,
      reasoning: bundledK3.reasoning,
      thinkingLevelMap: bundledK3.thinkingLevelMap,
      compat: bundledK3.compat,
    };
    const cnCfg: OpenClawConfig = {
      ...basePluginConfig,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: cnEndpoint,
            api: "openai-completions",
            models: [],
          },
        },
      },
    };

    await withPluginRuntimeGenerationScope(
      { metadataSnapshot, pluginRegistry: captured.registry },
      async () => {
        const routeResolution = resolveProviderModelRoutes({
          provider: "moonshot",
          modelId: bundledK3.id,
          config: cnCfg,
        });
        expect(routeResolution?.kind).toBe("routes");
        if (routeResolution?.kind !== "routes") {
          throw new Error("Expected Moonshot CN route resolution");
        }
        expect(routeResolution.routes).toHaveLength(1);
        const selectedRoute = routeResolution.routes[0];
        expect(selectedRoute).toMatchObject({
          api: "openai-completions",
          baseUrl: cnEndpoint,
          authRequirement: "api-key",
        });

        const { entry, runtimeEntry } = projectModelCatalogEntryForRoute({
          entry: bundledEntry,
          projection: { kind: "selected", route: selectedRoute },
          catalog: [bundledEntry],
        });
        expect(entry).toMatchObject({
          id: bundledK3.id,
          provider: "moonshot",
          api: "openai-completions",
          baseUrl: cnEndpoint,
          input: bundledK3.input,
          contextWindow: bundledK3.contextWindow,
          reasoning: bundledK3.reasoning,
          thinkingLevelMap: bundledK3.thinkingLevelMap,
        });
        expect(runtimeEntry.compat).toEqual(bundledK3.compat);
      },
    );
  });
});
