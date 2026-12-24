import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { readConfiguredProviderCatalogEntries } from "openclaw/plugin-sdk/provider-catalog-shared";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { runAnthropicVertexCatalog } from "./provider-catalog-runtime.js";
import {
  normalizeAnthropicVertexResolvedModel,
  resolveAnthropicVertexDynamicModel,
} from "./provider-catalog.js";
import { anthropicVertexProviderDiscovery } from "./provider-discovery.js";
import {
  resolveFastModeSupport,
  resolveVertexSearchResource,
  resolveVertexTargetResource,
  resolveThinkingProfile,
  supportsVertexFastMode,
  vertexSearchGrant,
} from "./provider-policy-api.js";

const PROVIDER_ID = "anthropic-vertex";

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Anthropic Vertex Provider",
  description: "Bundled Anthropic Vertex provider plugin",
  register(api) {
    api.registerProvider({
      ...anthropicVertexProviderDiscovery,
      catalog: {
        order: "simple",
        run: runAnthropicVertexCatalog,
      },
      resolveDynamicModel: ({ provider, modelId, modelRegistry, providerConfig }) =>
        modelRegistry.find(provider, modelId) ??
        resolveAnthropicVertexDynamicModel(modelId, providerConfig?.baseUrl),
      ...buildProviderReplayFamilyHooks({ family: "native-anthropic-by-model" }),
      normalizeResolvedModel: ({ modelId, model, config }) => {
        const normalized = normalizeAnthropicVertexResolvedModel(modelId, model);
        const wireModelId = resolveVertexTargetResource({
          config,
          provider: model.provider,
          api: model.api,
          modelId: model.id,
          modelParams: model.params,
          baseUrl: model.baseUrl,
        });
        return wireModelId !== model.wireModelId
          ? { ...(normalized ?? model), wireModelId }
          : normalized;
      },
      async resolveRequestOutputTokens(model, options) {
        const { resolveAnthropicVertexOptions } = await import("./stream-runtime.js");
        return resolveAnthropicVertexOptions(model, options).opts.maxTokens;
      },
      resolveThinkingProfile,
      resolveFastModeSupport,
      wrapStreamFn: ({
        streamFn,
        extraParams,
        config,
        nativeWebSearchAllowedByToolPolicy,
        sourceApi,
      }) => {
        if (
          !streamFn ||
          (nativeWebSearchAllowedByToolPolicy !== true &&
            extraParams?.fastMode === undefined &&
            extraParams?.fast_mode === undefined)
        ) {
          return streamFn;
        }
        return async (model, context, options) => {
          const resource =
            nativeWebSearchAllowedByToolPolicy === true &&
            resolveVertexSearchResource({
              config,
              provider: model.provider,
              api: sourceApi ?? model.api,
              modelId: model.id,
              modelParams: model.params,
              baseUrl: model.baseUrl,
            });
          const request = resource ? { ...options, [vertexSearchGrant]: resource } : options;
          if (
            (!extraParams?.fastMode && !extraParams?.fast_mode) ||
            !supportsVertexFastMode(model)
          ) {
            return streamFn(model, context, request);
          }
          const { resolveAnthropicFastMode, streamWithPayloadPatch } =
            await import("openclaw/plugin-sdk/provider-stream-shared");
          return resolveAnthropicFastMode(extraParams)
            ? streamWithPayloadPatch(streamFn, model, context, request, (payload) => {
                payload.speed = "fast";
              })
            : streamFn(model, context, request);
        };
      },
      augmentModelCatalog: ({ config }) =>
        readConfiguredProviderCatalogEntries({
          config,
          providerId: PROVIDER_ID,
        }),
    });
  },
});
