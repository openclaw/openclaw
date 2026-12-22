import type { ProviderNormalizeResolvedModelContext } from "openclaw/plugin-sdk/core";
import { applyAuthProfileConfig } from "openclaw/plugin-sdk/provider-auth";
import {
  resolveClaudeThinkingProfile,
  supportsClaudeNativeMaxEffort,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
  type ProviderPlugin,
} from "openclaw/plugin-sdk/provider-model-shared";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { apiKeyAuthMethod, entraIdAuthMethod } from "./auth.js";
import { prepareFoundryRuntimeAuth } from "./runtime.js";
import {
  PROVIDER_ID,
  buildFoundryModelConfig,
  buildFoundryProviderBaseUrl,
  extractFoundryEndpoint,
  isFoundryProviderApi,
  normalizeFoundryEndpoint,
  resolveFoundryModelCapabilities,
  resolveFoundryTargetProfileId,
} from "./shared.js";

const { wrapStreamFn: wrapOpenAIResponsesStreamFn } = buildProviderStreamFamilyHooks(
  "openai-responses-defaults",
);

const wrapMicrosoftFoundryStreamFn: NonNullable<ProviderPlugin["wrapStreamFn"]> = (ctx) => {
  if (ctx.model?.api !== "openai-responses") {
    return ctx.streamFn ?? null;
  }

  const baseStreamFn = ctx.streamFn;
  if (!baseStreamFn) {
    return wrapOpenAIResponsesStreamFn?.(ctx) ?? null;
  }

  const streamFnWithResponsesReplayIds: NonNullable<typeof ctx.streamFn> = (
    model,
    context,
    options,
  ) =>
    baseStreamFn(model, context, {
      ...options,
      // Foundry validates encrypted reasoning replay against the original item id,
      // even though its Responses endpoint does not support persisted `store`.
      replayResponsesItemIds: true,
    } as typeof options & { replayResponsesItemIds: true });

  return (
    wrapOpenAIResponsesStreamFn?.({
      ...ctx,
      streamFn: streamFnWithResponsesReplayIds,
    }) ?? streamFnWithResponsesReplayIds
  );
};

function resolveFoundryBackingModel(id: string, name?: string): string | undefined {
  // A configured name can be a display label. Manual setup also uses bare gpt-5
  // for the combined GPT and o-series option. Neither identifies a backing model.
  const backing = name?.trim().toLowerCase();
  return backing &&
    backing !== id &&
    backing !== "gpt-5" &&
    /^(?:gpt-\d|o[134](?=-|$)|claude-|deepseek-v4(?=-|$))[a-z0-9.-]*$/.test(backing)
    ? backing
    : undefined;
}

// Deployment IDs and display names can both be aliases. Resolve the same
// backing model on selection and execution so normalization can't erase it.
function foundryModelName(model?: Pick<ModelDefinitionConfig, "id" | "name" | "params">) {
  const canonical = normalizeOptionalString(model?.params?.canonicalModelId);
  if (!model || !canonical) {
    return model?.name;
  }
  // Manual setup can seed a placeholder. A later config merge can supply
  // the real model name while preserving the old params object.
  return (canonical === model.id || canonical.toLowerCase() === "gpt-5") &&
    resolveFoundryBackingModel(model.id, model.name)
    ? model.name
    : canonical;
}

function normalizeFoundryModel<
  T extends Pick<
    ModelDefinitionConfig,
    "name" | "reasoning" | "thinkingLevelMap" | "params" | "compat"
  >,
>(
  model: T,
  endpoint: string,
  modelId: string,
  capabilities: ReturnType<typeof resolveFoundryModelCapabilities>,
  preserveExplicitReasoningEffort: boolean,
) {
  const explicitSupportsReasoningEffort = model.compat?.supportsReasoningEffort;
  const explicitMaxTokensField =
    model.compat?.maxTokensField ??
    (preserveExplicitReasoningEffort ? "max_completion_tokens" : undefined);
  return {
    ...model,
    name: normalizeOptionalString(model.name) ?? capabilities.modelName,
    api: capabilities.api,
    baseUrl: buildFoundryProviderBaseUrl(
      endpoint,
      modelId,
      capabilities.modelName,
      capabilities.api,
    ),
    reasoning: capabilities.reasoning || model.reasoning,
    thinkingLevelMap: capabilities.thinkingLevelMap ?? model.thinkingLevelMap,
    params: { ...model.params, canonicalModelId: capabilities.modelName },
    input: capabilities.input,
    ...(capabilities.compat
      ? {
          compat: {
            ...model.compat,
            ...capabilities.compat,
            ...(explicitSupportsReasoningEffort !== undefined
              ? { supportsReasoningEffort: explicitSupportsReasoningEffort }
              : preserveExplicitReasoningEffort
                ? { supportsReasoningEffort: true }
                : undefined),
            ...(explicitMaxTokensField ? { maxTokensField: explicitMaxTokensField } : {}),
          },
        }
      : {}),
  };
}

export function buildMicrosoftFoundryProvider(): ProviderPlugin {
  return {
    id: PROVIDER_ID,
    label: "Microsoft Foundry",
    docsPath: "/providers/models",
    envVars: ["AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT"],
    auth: [entraIdAuthMethod, apiKeyAuthMethod],
    onModelSelected: async (ctx) => {
      const providers = ctx.config.models?.providers;
      const providerConfig = providers?.[PROVIDER_ID];
      if (
        !providers ||
        !providerConfig ||
        !providerConfig.baseUrl?.trim() ||
        !providerConfig.models ||
        !ctx.model.startsWith(`${PROVIDER_ID}/`)
      ) {
        return;
      }
      const selectedModelId = ctx.model.slice(`${PROVIDER_ID}/`.length);
      const configuredModels = providerConfig.models;
      const existingModel = configuredModels.find((model) => model.id === selectedModelId);
      const existingModelApi = isFoundryProviderApi(existingModel?.api)
        ? existingModel.api
        : undefined;
      const providerApiForExistingModel =
        existingModel && isFoundryProviderApi(providerConfig.api) ? providerConfig.api : undefined;
      const selectedModelCapabilities = resolveFoundryModelCapabilities(
        selectedModelId,
        foundryModelName(existingModel),
        existingModelApi ?? providerApiForExistingModel,
        existingModel?.input,
      );
      const providerEndpoint = normalizeFoundryEndpoint(providerConfig.baseUrl);
      const selectedProviderEndpoint =
        extractFoundryEndpoint(existingModel?.baseUrl) ?? providerEndpoint;
      const nextModels = configuredModels.map((model) => {
        if (model.id !== selectedModelId) {
          return model;
        }
        const selectedModelEndpoint = extractFoundryEndpoint(model.baseUrl) ?? providerEndpoint;
        return normalizeFoundryModel(
          model,
          selectedModelEndpoint,
          selectedModelId,
          selectedModelCapabilities,
          !selectedModelCapabilities.reasoning &&
            model.reasoning &&
            model.compat?.supportsReasoningEffort !== false,
        );
      });
      if (!nextModels.some((model) => model.id === selectedModelId)) {
        nextModels.push(
          buildFoundryModelConfig(providerEndpoint, selectedModelId, selectedModelCapabilities),
        );
      }
      const nextProviderConfig: ModelProviderConfig = {
        ...providerConfig,
        baseUrl: buildFoundryProviderBaseUrl(
          selectedProviderEndpoint,
          selectedModelId,
          selectedModelCapabilities.modelName,
          selectedModelCapabilities.api,
        ),
        api: selectedModelCapabilities.api,
        models: nextModels,
      };
      const targetProfileId = resolveFoundryTargetProfileId(ctx.config);
      if (targetProfileId) {
        ctx.config.auth = applyAuthProfileConfig(ctx.config, {
          profileId: targetProfileId,
          provider: PROVIDER_ID,
          mode: "api_key",
        }).auth;
      }
      providers[PROVIDER_ID] = nextProviderConfig;
    },
    resolveThinkingProfile: ({ modelId, params }) => {
      const modelName =
        typeof params?.canonicalModelId === "string" ? params.canonicalModelId : undefined;
      const capabilities = resolveFoundryModelCapabilities(modelId, modelName);
      if (!capabilities.reasoning || capabilities.api !== "anthropic-messages") {
        return undefined;
      }
      return resolveClaudeThinkingProfile(capabilities.modelName, undefined, {
        includeNativeMax: supportsClaudeNativeMaxEffort({ id: capabilities.modelName }),
      });
    },
    normalizeResolvedModel: ({ modelId, model }: ProviderNormalizeResolvedModelContext) => {
      const endpoint = extractFoundryEndpoint(model.baseUrl ?? "");
      if (!endpoint) {
        return model;
      }
      const capabilities = resolveFoundryModelCapabilities(
        modelId,
        foundryModelName(model),
        isFoundryProviderApi(model.api) ? model.api : undefined,
        model.input,
      );
      return normalizeFoundryModel(
        model,
        endpoint,
        modelId,
        capabilities,
        !capabilities.reasoning && model.reasoning,
      );
    },
    wrapStreamFn: wrapMicrosoftFoundryStreamFn,
    prepareRuntimeAuthV2: prepareFoundryRuntimeAuth,
  };
}
