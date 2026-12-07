import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildManifestModelProviderConfig } from "../../plugin-sdk/provider-catalog-shared.js";
import { acquireBundledCapabilityRuntimeRegistry } from "../../plugins/bundled-capability-runtime.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { materializePreparedRuntimeModel } from "../runtime-plan/materialize-model.js";
import { prepareAgentRuntimeAuth } from "../runtime-plan/prepare-auth.js";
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
const globalEndpoint = "https://api.moonshot.ai/v1";
const cnEndpoint = "https://api.moonshot.cn/v1";
const config: OpenClawConfig = {
  plugins: { allow: ["moonshot"], entries: { moonshot: { enabled: true } } },
};
let captured: Awaited<ReturnType<typeof acquireBundledCapabilityRuntimeRegistry>>;

beforeAll(async () => {
  captured = await acquireBundledCapabilityRuntimeRegistry({
    pluginIds: ["moonshot"],
    config,
    preferBuiltPluginArtifacts: false,
    env: {
      ...process.env,
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../../extensions", import.meta.url)),
    },
  });
});
afterAll(() => captured?.release());

// Issue #214330: CN onboarding writes a connection-only provider entry (merge mode leaves
// `models: []`); bundled Kimi models must still resolve on the native China endpoint.
it.each([
  { name: "global endpoint", baseUrl: globalEndpoint },
  { name: "CN endpoint", baseUrl: cnEndpoint },
])(
  "resolves bundled Kimi models with an empty merge-mode row list on the $name",
  async ({ baseUrl }) => {
    const cfg: OpenClawConfig = {
      ...config,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            api: "openai-completions",
            baseUrl,
            models: [],
          },
        },
      },
    };
    await withPluginRuntimeGenerationScope(
      { metadataSnapshot, pluginRegistry: captured.registry },
      async () => {
        const authStorage = AuthStorage.inMemory({});
        const modelRegistry = ModelRegistry.fromCapturedSources(
          authStorage,
          "/unused/models.json",
          {
            modelsJsonContents: null,
            pluginCatalogs: [],
            pluginMetadataSnapshot: metadataSnapshot,
            staticProviderConfigs: { moonshot: staticProvider },
          },
        );
        for (const modelId of ["kimi-k3", "kimi-k3.1-pro"]) {
          expect(modelRegistry.find("moonshot", modelId)?.baseUrl).toBe(globalEndpoint);
          const resolved = await resolveModelAsync("moonshot", modelId, "/unused-agent", cfg, {
            authStorage,
            modelRegistry,
            skipAgentDiscovery: true,
            authProfileMode: "api_key",
          });
          expect(resolved.error).toBeUndefined();
          expect(resolved.model).toMatchObject({
            id: modelId,
            baseUrl,
            api: "openai-completions",
          });
          // The repair must not write generated catalog rows into the saved merge-mode config.
          expect(cfg.models?.providers?.moonshot?.models).toEqual([]);
        }
      },
    );
  },
);

// Review finding (P1): an authored model endpoint owns its route. Falling through to the
// provider's native endpoint recorded a route the resolved proxy model never matches, so
// runtime materialization rejected a previously working authored configuration.
it("materializes an authored proxy row while the provider keeps its native endpoint", async () => {
  const proxyEndpoint = "https://proxy.example.test/v1";
  const cfg: OpenClawConfig = {
    ...config,
    models: {
      providers: {
        moonshot: {
          api: "openai-completions",
          baseUrl: globalEndpoint,
          apiKey: "test-key",
          models: staticProvider.models.map((model) => ({ ...model, baseUrl: proxyEndpoint })),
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
        staticProviderConfigs: { moonshot: staticProvider },
      });
      const resolved = await resolveModelAsync("moonshot", "kimi-k3", "/unused-agent", cfg, {
        authStorage,
        modelRegistry,
        skipAgentDiscovery: true,
        authProfileMode: "api_key",
      });
      expect(resolved.error).toBeUndefined();
      const model = {
        ...expectDefined(resolved.model, "authored proxy model"),
        provider: "moonshot",
      };
      expect(model.baseUrl).toBe(proxyEndpoint);
      const prepared = prepareAgentRuntimeAuth({
        provider: "moonshot",
        modelId: "kimi-k3",
        modelApi: model.api,
        modelBaseUrl: model.baseUrl,
        config: cfg,
        env: {},
        metadataSnapshot,
        authProfileStore: { version: 1, profiles: {} },
      });
      await expect(
        materializePreparedRuntimeModel({
          plan: prepared.plan,
          provider: "moonshot",
          modelId: "kimi-k3",
          config: cfg,
          metadataSnapshot,
          model,
          resolveModel: async () => ({ model }),
        }),
      ).resolves.toMatchObject({ id: "kimi-k3", baseUrl: proxyEndpoint });
    },
  );
});

// Review finding: auth evaluation observes the bundled catalog row (global endpoint) while the
// operator configured the China endpoint. The configured endpoint owns precedence, so the plan
// must not record the observed global route.
it("plans the configured China endpoint when auth observes the bundled global row", async () => {
  const cfg: OpenClawConfig = {
    ...config,
    models: {
      providers: {
        moonshot: {
          api: "openai-completions",
          baseUrl: cnEndpoint,
          apiKey: "test-key",
          models: [],
        },
      },
    },
  };
  await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      const prepared = prepareAgentRuntimeAuth({
        provider: "moonshot",
        modelId: "kimi-k3",
        modelApi: "openai-completions",
        modelBaseUrl: globalEndpoint,
        config: cfg,
        env: {},
        metadataSnapshot,
        authProfileStore: { version: 1, profiles: {} },
      });
      expect(prepared.plan.modelRoute).toMatchObject({
        api: "openai-completions",
        baseUrl: cnEndpoint,
        authRequirement: "api-key",
      });
    },
  );
});

// Review finding: Moonshot enables live model discovery, so ids outside the bundled manifest rows
// must resolve on the configured native endpoint too. The extra registry row stands in for a
// discovered model; no live discovery call is made.
it("resolves a discovered model id that the bundled catalog rows do not list", async () => {
  const discoveredId = "kimi-k2.6";
  const template = expectDefined(catalog.models[0], "bundled catalog row");
  const discoveredProvider = buildManifestModelProviderConfig({
    providerId: "moonshot",
    catalog: {
      ...catalog,
      models: [...catalog.models, { ...template, id: discoveredId, name: "Kimi K2.6" }],
    },
  });
  const cfg: OpenClawConfig = {
    ...config,
    models: {
      mode: "merge",
      providers: {
        moonshot: {
          api: "openai-completions",
          baseUrl: cnEndpoint,
          models: [],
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
        staticProviderConfigs: { moonshot: discoveredProvider },
      });
      expect(modelRegistry.find("moonshot", discoveredId)?.baseUrl).toBe(globalEndpoint);
      const resolved = await resolveModelAsync("moonshot", discoveredId, "/unused-agent", cfg, {
        authStorage,
        modelRegistry,
        skipAgentDiscovery: true,
        authProfileMode: "api_key",
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: discoveredId,
        baseUrl: cnEndpoint,
        api: "openai-completions",
      });
      expect(cfg.models?.providers?.moonshot?.models).toEqual([]);
    },
  );
});

// Review finding: the provider owns one transport. An explicitly configured different API must
// not be re-declared as an openai-completions route.
it("withholds provider routes when the configured API is not the native transport", async () => {
  const cfg: OpenClawConfig = {
    ...config,
    models: {
      providers: {
        moonshot: {
          api: "openai-responses",
          baseUrl: cnEndpoint,
          apiKey: "test-key",
          models: [],
        },
      },
    },
  };
  await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      const prepared = prepareAgentRuntimeAuth({
        provider: "moonshot",
        modelId: "kimi-k3",
        modelApi: "openai-responses",
        modelBaseUrl: cnEndpoint,
        config: cfg,
        env: {},
        metadataSnapshot,
        authProfileStore: { version: 1, profiles: {} },
      });
      expect(prepared.plan.modelRoute).toBeUndefined();
    },
  );
});
