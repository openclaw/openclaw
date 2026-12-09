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
import { createVendorModelFactsResolver } from "../bundled-model-identity-facts.js";
import { modelTransportRoutesMatch } from "../model-compat-catalog.js";
import { canonicalizeOpenAIModelId } from "../openai-routing.js";
import { inheritModelProviderRequestRouteFacts } from "../provider-request-config.js";
import { getRegisteredToolSchemaProfile } from "../sessions/model-registry-runtime.js";
import type { ModelRegistry } from "../sessions/model-registry.js";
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
  // Bind provider hooks only when model resolution requests them.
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
    // Target-provider resolution keeps owner hooks, but avoids broad
    // cross-provider hooks that can load unrelated bundled provider runtimes.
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

// Bundled vendor rows are fixed for the process, so one resolver serves every lookup.
let resolveVendorModelFacts: ReturnType<typeof createVendorModelFactsResolver> | undefined;

/** A route that does not declare a model fact inherits it from the vendor's own row. */
function withVendorModelFacts<T extends Model & ProviderRuntimeModel>(model: T): T {
  if (
    typeof model.id !== "string" ||
    model.compat?.requiresReasoningContentOnAssistantMessages !== undefined
  ) {
    return model;
  }
  const facts = (resolveVendorModelFacts ??= createVendorModelFactsResolver())(model);
  return facts ? { ...model, compat: { ...model.compat, ...facts } } : model;
}

export function normalizeResolvedModel(params: {
  provider: string;
  model: Model;
  modelRegistry?: ModelRegistry;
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
  const pluginNormalized = runtimeHooks.normalizeProviderResolvedModelWithPlugin({
    ...hookParams,
    context: { ...modelContext },
  }) as Model | undefined;
  const pluginModel = pluginNormalized ?? normalizedInputModel;
  let transportNormalized = runtimeHooks.applyProviderResolvedTransportWithPlugin?.({
    ...hookParams,
    context: {
      ...modelContext,
      // Provider normalizers can update the model in place.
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
  const routedModel = normalizeModelCompat(transportNormalized ?? pluginModel) as Model &
    ProviderRuntimeModel;
  const priorProfile = routedModel.compat?.toolSchemaProfile;
  const schemaProfile =
    !priorProfile || priorProfile === "gemini-json-schema"
      ? getRegisteredToolSchemaProfile(params.modelRegistry, routedModel.api)
      : priorProfile;
  const normalizedModel = withVendorModelFacts(
    priorProfile !== schemaProfile
      ? { ...routedModel, compat: { ...routedModel.compat, toolSchemaProfile: schemaProfile } }
      : routedModel,
  );
  // Rebuilding provider hooks may drop the host-prepared timeout. Restore it
  // only when the final model does not declare a provider-owned override.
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
  // Capture the final route's preference once; tool construction must not reload provider policy.
  const modelWithToolSearch = {
    ...modelWithProviderTimeout,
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
