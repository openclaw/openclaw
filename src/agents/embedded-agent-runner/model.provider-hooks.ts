import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Api, Model } from "../../llm/types.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { normalizeModelCompat } from "../../plugins/provider-model-compat.js";
import { resolveProviderPolicySurface } from "../../plugins/provider-public-artifacts.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import {
  applyProviderResolvedTransportWithPlugin,
  buildProviderUnknownModelHintWithPlugin,
  normalizeProviderResolvedModelWithPlugin,
  normalizeProviderTransportWithPlugin,
  prepareProviderDynamicModel,
  runProviderDynamicModel,
  shouldPreferProviderRuntimeResolvedModel,
} from "../../plugins/provider-runtime.js";
import { resolveVendorModelFacts } from "../bundled-model-identity-facts.js";
import { modelTransportRoutesMatch } from "../model-compat-catalog.js";
import { canonicalizeOpenAIModelId } from "../openai-routing.js";
import { inheritModelProviderRequestRouteFacts } from "../provider-request-config.js";
import {
  normalizeResolvedTransportApi,
  resolveProviderModelInput,
} from "./model.inline-provider.js";
import type { ProviderRuntimeHooks } from "./model.provider-hooks.types.js";
export type { ProviderRuntimeHooks } from "./model.provider-hooks.types.js";

let targetProviderRuntimeHooks: ProviderRuntimeHooks | undefined;
let defaultProviderRuntimeHooks: ProviderRuntimeHooks | undefined;

const STATIC_PROVIDER_RUNTIME_HOOKS: ProviderRuntimeHooks = {
  applyProviderResolvedTransportWithPlugin: () => undefined,
  buildProviderUnknownModelHintWithPlugin: () => undefined,
  prepareProviderDynamicModel: async () => {},
  runProviderDynamicModel: () => undefined,
  normalizeProviderResolvedModelWithPlugin: () => undefined,
  normalizeProviderTransportWithPlugin: () => undefined,
};

export function resolveRuntimeHooks(params?: {
  runtimeHooks?: ProviderRuntimeHooks;
  skipProviderRuntimeHooks?: boolean;
  skipAgentDiscovery?: boolean;
}): ProviderRuntimeHooks {
  if (params?.skipProviderRuntimeHooks) {
    return STATIC_PROVIDER_RUNTIME_HOOKS;
  }
  if (params?.runtimeHooks) {
    return params.runtimeHooks;
  }
  targetProviderRuntimeHooks ??= {
    resolveToolSearchMode: (context) => {
      const metadataSnapshot = getCurrentPluginMetadataSnapshot({
        allowScopedSnapshot: true,
        allowWorkspaceScopedSnapshot: true,
      });
      const metadata = {
        manifestRegistry: metadataSnapshot?.manifestRegistry,
      };
      const policy =
        resolveProviderPolicySurface(context.provider, metadata)?.resolveToolSearchMode ??
        (context.api !== context.provider
          ? resolveProviderPolicySurface(context.api, metadata)?.resolveToolSearchMode
          : undefined);
      return policy?.(context);
    },
    buildProviderUnknownModelHintWithPlugin,
    prepareProviderDynamicModel,
    runProviderDynamicModel,
    shouldPreferProviderRuntimeResolvedModel,
    normalizeProviderResolvedModelWithPlugin,
    applyProviderResolvedTransportWithPlugin: () => undefined,
    normalizeProviderTransportWithPlugin: () => undefined,
  };
  if (params?.skipAgentDiscovery) {
    return targetProviderRuntimeHooks;
  }
  return (defaultProviderRuntimeHooks ??= {
    ...targetProviderRuntimeHooks,
    applyProviderResolvedTransportWithPlugin,
    normalizeProviderTransportWithPlugin,
  });
}

function withVendorModelFacts<T extends Model & ProviderRuntimeModel>(model: T): T {
  if (
    typeof model.id !== "string" ||
    model.compat?.requiresReasoningContentOnAssistantMessages !== undefined
  ) {
    return model;
  }
  const replay = resolveVendorModelFacts(model)?.requiresReasoningContentOnAssistantMessages;
  return replay === undefined
    ? model
    : {
        ...model,
        compat: { ...model.compat, requiresReasoningContentOnAssistantMessages: replay },
      };
}

export function normalizeResolvedModel(params: {
  configuredCompat?: ProviderRuntimeModel["compat"];
  provider: string;
  model: Model;
  cfg?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  runtimeHooks?: ProviderRuntimeHooks;
}): Model {
  const normalizeModelCost = (cost: unknown): Model["cost"] => {
    if (!cost || typeof cost !== "object" || Array.isArray(cost)) {
      return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    }
    const record = cost as Partial<Model["cost"]>;
    const normalized = {
      input: asFiniteNumber(record.input) ?? 0,
      output: asFiniteNumber(record.output) ?? 0,
      cacheRead: asFiniteNumber(record.cacheRead) ?? 0,
      cacheWrite: asFiniteNumber(record.cacheWrite) ?? 0,
    };
    return (["input", "output", "cacheRead", "cacheWrite"] as const).every(
      (key) => normalized[key] === record[key],
    )
      ? (record as Model["cost"])
      : { ...cost, ...normalized };
  };

  const normalizedInputModel = {
    ...params.model,
    input: resolveProviderModelInput({
      provider: params.provider,
      modelId: params.model.id,
      modelName: params.model.name,
      input: params.model.input,
    }),
    cost: normalizeModelCost(params.model.cost),
  } as Model & ProviderRuntimeModel;
  const runtimeHooks = params.runtimeHooks ?? resolveRuntimeHooks();
  const hookParams = {
    provider: params.provider,
    config: params.cfg,
    workspaceDir: params.workspaceDir,
  };
  const modelContext = {
    ...hookParams,
    agentDir: params.agentDir,
    modelId: normalizedInputModel.id,
    model: normalizedInputModel,
  };
  const compat = params.configuredCompat;
  const pluginNormalized = runtimeHooks.normalizeProviderResolvedModelWithPlugin({
    ...hookParams,
    context: {
      ...modelContext,
      phase: "configured",
      ...(compat
        ? {
            configuredCompat: {
              supportsUsageInStreaming: compat.supportsUsageInStreaming,
              supportsPromptCacheKey: compat.supportsPromptCacheKey,
              supportsLongCacheRetention: compat.supportsLongCacheRetention,
            },
          }
        : {}),
    },
  }) as Model | undefined;
  const pluginModel = pluginNormalized ?? normalizedInputModel;
  let transportNormalized = runtimeHooks.applyProviderResolvedTransportWithPlugin?.({
    ...hookParams,
    context: {
      ...modelContext,
      modelId: normalizedInputModel.id,
      model: pluginModel as never,
    },
  }) as Model | undefined;
  if (transportNormalized == null) {
    const normalized = runtimeHooks.normalizeProviderTransportWithPlugin({
      ...hookParams,
      modelId: pluginModel.id,
      context: {
        ...hookParams,
        modelId: pluginModel.id,
        api: pluginModel.api,
        baseUrl: pluginModel.baseUrl,
      },
    }) as { api?: Api | null; baseUrl?: string } | undefined;
    const api = normalizeResolvedTransportApi(normalized?.api) ?? pluginModel.api;
    const baseUrl = normalized?.baseUrl ?? pluginModel.baseUrl;
    if (api !== pluginModel.api || baseUrl !== pluginModel.baseUrl) {
      transportNormalized = { ...pluginModel, api, baseUrl };
    }
  }
  const normalizedModel = withVendorModelFacts(
    normalizeModelCompat(transportNormalized ?? pluginModel) as Model & ProviderRuntimeModel,
  );
  const modelWithProviderTimeout =
    normalizedModel.requestTimeoutMs === undefined &&
    normalizedInputModel.requestTimeoutMs !== undefined
      ? { ...normalizedModel, requestTimeoutMs: normalizedInputModel.requestTimeoutMs }
      : normalizedModel;
  const providerConfig = findNormalizedProviderValue(
    params.cfg?.models?.providers,
    params.provider,
  );
  const toolSearchMode =
    runtimeHooks.resolveToolSearchMode?.({
      provider: params.provider,
      modelId: modelWithProviderTimeout.id,
      api: modelWithProviderTimeout.api,
      baseUrl: modelWithProviderTimeout.baseUrl,
    }) ??
    (providerConfig?.localService &&
    modelTransportRoutesMatch(
      { baseUrl: providerConfig.baseUrl },
      { baseUrl: modelWithProviderTimeout.baseUrl },
    )
      ? "tools"
      : undefined);
  const modelWithToolSearch = {
    ...modelWithProviderTimeout,
    // Resolve this after transport hooks. A stale reasoning flag must not disable
    // required thinking in session clamping or the checkpoint request.
    reasoning:
      modelWithProviderTimeout.reasoning ||
      modelWithProviderTimeout.compat?.thinkingRequired === true,
    toolSearchMode,
    ...(providerConfig?.remote ? { remote: true as const } : {}),
  };
  const canonicalModelId = canonicalizeOpenAIModelId(params.provider, modelWithToolSearch.id);
  return inheritModelProviderRequestRouteFacts(
    params.model,
    canonicalModelId === modelWithToolSearch.id
      ? modelWithToolSearch
      : {
          ...modelWithToolSearch,
          id: canonicalModelId,
          name:
            canonicalizeOpenAIModelId(params.provider, modelWithToolSearch.name) ===
            canonicalModelId
              ? canonicalModelId
              : modelWithToolSearch.name,
        },
  );
}
