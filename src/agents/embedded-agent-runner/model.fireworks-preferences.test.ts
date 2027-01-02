import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../../test/helpers/media-generation/bundled-provider-builders.js";
import { materializeRuntimeConfig } from "../../config/materialize.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { streamSimple } from "../../plugin-sdk/llm.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.types.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { createEmptyPreparedModelRuntimeFixture } from "./model.fixture.test-support.js";
import { buildInlineProviderModels } from "./model.inline-provider.js";
import { createEmptyAgentDiscoveryStores, resolveModelAsync } from "./model.js";
import { resolveRuntimeHooks } from "./model.provider-hooks.js";
import { createPreparedConfiguredRuntimeModelLookup } from "./model.static-id.js";

const provider = "fireworks";
const agentDir = join(tmpdir(), provider);
const glmId = "accounts/fireworks/routers/glm-5p3-fast";
const customId = "accounts/fireworks/routers/custom";
const baseUrl = "https://api.fireworks.ai/inference/v1";
const proxy = "https://proxy.example/v1";
const route = { api: "openai-completions", baseUrl } as const;
const catalogModel = {
  ...makeProviderModelFixture({ provider, id: glmId, ...route }),
  contextWindow: 16_000,
};
const { api: _api, baseUrl: _endpoint, provider: _provider, ...catalogDefinition } = catalogModel;
function createCatalogFixture() {
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: provider,
        providers: [provider],
        modelCatalog: {
          discovery: { [provider]: "static" },
          providers: { [provider]: { ...route, models: [catalogDefinition] } },
        },
      },
    ],
  });
  return { metadataSnapshot };
}

function createResolutionOptions(
  config: OpenClawConfig,
  { metadataSnapshot }: ReturnType<typeof createCatalogFixture>,
  providerId = provider,
) {
  const stores = createEmptyAgentDiscoveryStores();
  stores.modelRegistry.registerProvider(providerId, { ...route, models: [catalogModel] });
  const configuredRuntimeModels = [
    { provider: providerId, modelId: catalogModel.id, model: catalogModel },
  ];
  const preparedModelRuntime: PreparedModelRuntimeSnapshot = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir,
      config,
      metadataSnapshot,
      createStores: () => stores,
    }),
    configuredRuntimeModels,
    findConfiguredRuntimeModel: createPreparedConfiguredRuntimeModelLookup(
      configuredRuntimeModels,
      metadataSnapshot,
    ),
    inlineProviderModels: buildInlineProviderModels(config.models?.providers ?? {}),
  };
  return { ...stores, preparedModelRuntime, skipAgentDiscovery: true };
}

const off = { supportsUsageInStreaming: false, supportsPromptCacheKey: false };
const row = (id: string, disabled = false): ModelDefinitionConfig => ({
  ...catalogDefinition,
  id,
  ...(disabled ? { compat: off } : {}),
});
const configured = (models: ModelDefinitionConfig[], endpoint = baseUrl): ModelProviderConfig => ({
  ...route,
  baseUrl: endpoint,
  models,
});
const saved = row(glmId, true);

it.each<[string, string, Record<string, ModelProviderConfig>, boolean]>([
  [
    "legacy qualified row",
    glmId,
    { fireworks: { baseUrl, models: [row(`fireworks/${glmId}`, true)] } },
    false,
  ],
  [
    "legacy custom row",
    customId,
    { fireworks: { baseUrl, models: [row(`fireworks/${customId}`, true)] } },
    false,
  ],
  [
    "exact ID before legacy fallback",
    glmId,
    { fireworks: configured([row(`fireworks/${glmId}`, true), row(glmId)]) },
    true,
  ],
  ["merged rows", glmId, { fireworks: configured([row(glmId), saved]) }, false],
  ["foreign prefix", glmId, { fireworks: configured([row(`other/${glmId}`, true)]) }, true],
  [
    "no canonical rows",
    glmId,
    { Fireworks: configured([saved]), fireworks: configured([]) },
    false,
  ],
  [
    "unrelated canonical row",
    glmId,
    { Fireworks: configured([saved]), fireworks: configured([row(customId)]) },
    false,
  ],
  [
    "matching canonical row",
    glmId,
    { Fireworks: configured([saved]), fireworks: configured([row(glmId)]) },
    true,
  ],
  [
    "merged trimmed keys",
    glmId,
    {
      fireworks: configured([]),
      Fireworks: configured([row(glmId)]),
      " Fireworks ": configured([saved]),
    },
    false,
  ],
  [
    "explicit HTTPS port",
    glmId,
    { fireworks: configured([saved], "https://API.FIREWORKS.AI:443/inference/v1/") },
    false,
  ],
  [
    "proxy parent with blank inline URL",
    glmId,
    { fireworks: configured([]), Fireworks: configured([{ ...saved, baseUrl: "  " }], proxy) },
    false,
  ],
  ["custom router", customId, { fireworks: configured([row(customId, true)]) }, false],
  ["catalog router", glmId, { fireworks: configured([saved]) }, false],
  ["padded provider URL", glmId, { fireworks: configured([saved], `${baseUrl} `) }, false],
  [
    "padded model URL",
    glmId,
    { fireworks: configured([{ ...saved, baseUrl: ` ${baseUrl}/ ` }]) },
    false,
  ],
  ["blank model URL", glmId, { fireworks: configured([{ ...saved, baseUrl: " " }]) }, false],
  ["blank provider URL", customId, { fireworks: configured([], " ") }, true],
  ["proxy alias", glmId, { "fireworks-ai": configured([saved], proxy) }, true],
  ["native router independent of template", customId, { fireworks: configured([saved]) }, true],
])("serializes Fireworks preferences for %s", async (_name, id, providers, enabled) => {
  const plugin = await registerSingleProviderPlugin(await loadBundledProviderPlugin(provider));
  const fixture = createCatalogFixture();
  const source = { models: { providers } };
  for (const config of [
    source,
    materializeRuntimeConfig(source, {
      manifestRegistry: fixture.metadataSnapshot.manifestRegistry,
    }),
  ]) {
    const resolved = await resolveModelAsync(provider, id, agentDir, config, {
      ...createResolutionOptions(config, fixture),
      authProfileMode: "api_key",
      runtimeHooks: {
        ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
        normalizeProviderResolvedModelWithPlugin: ({ context }) =>
          plugin.normalizeResolvedModel?.(context),
        runProviderDynamicModel: ({ context }) => plugin.resolveDynamicModel?.(context),
      },
    });
    const { model } = resolved;
    assert(model);
    expect(model.compat).toMatchObject({
      supportsUsageInStreaming: enabled,
      supportsPromptCacheKey: enabled,
    });
    let serialized = "";
    const stream = streamSimple(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
      {
        apiKey: "synthetic-unused-key",
        sessionId: "synthetic-session",
        onPayload(payload) {
          serialized = JSON.stringify(payload);
          throw new Error("captured before request");
        },
      },
    );
    expect((await stream.result()).errorMessage).toBe("captured before request");
    const payload: unknown = JSON.parse(serialized);
    expect(payload).toHaveProperty("stream", true);
    if (enabled) {
      expect(payload).toHaveProperty("stream_options.include_usage", true);
      expect(payload).toHaveProperty("prompt_cache_key", "synthetic-session");
    } else {
      expect(payload).not.toHaveProperty("stream_options");
      expect(payload).not.toHaveProperty("prompt_cache_key");
    }
  }
});
