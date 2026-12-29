import { supportsNativeOpenAIResponsesEndpoint } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "../plugins/plugin-cache.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import { matchesProviderPluginRef } from "../plugins/provider-registry-shared.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type { UltrafastFallback } from "../shared/fast-mode.js";
import { trackFastModeCatalog } from "./fast-mode-support.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { resolveModelExtraParamSources } from "./model-extra-params.js";
import {
  resolveProviderFastModeRequestCapabilities,
  resolveProviderRequestCapabilities,
} from "./provider-attribution.js";
import { getModelProviderRequestRouteFacts } from "./provider-request-config.js";

type ModelSpeedPolicy = {
  supportsFastMode?: boolean;
  serviceTiers?: readonly string[];
  supportsServiceTierRecovery?: boolean;
};

type FastModeAnswer = {
  pluginId: string;
  resolve: () => boolean | undefined;
  support: boolean | undefined;
};

export function createModelSpeedPolicyResolver(params: {
  cfg: OpenClawConfig;
  agentId: string;
  catalog: readonly ModelCatalogEntry[];
  metadataSnapshot: PluginMetadataSnapshot;
  pluginRegistry?: PluginRegistry;
  isCurrent?: () => boolean;
}) {
  const policies = withPluginCache(
    getPluginMetadataSnapshotCache(params.metadataSnapshot),
    () =>
      new Map(
        [...new Set(params.catalog.map((entry) => normalizeProviderId(entry.provider)))].map(
          (provider) => {
            const registered = params.pluginRegistry?.providers.find(({ provider: candidate }) =>
              matchesProviderPluginRef(candidate, provider),
            );
            const policy = resolveProviderPolicySurface(provider, {
              manifestRegistry: params.metadataSnapshot.manifestRegistry,
            });
            return [
              provider,
              {
                fastModePluginId: registered?.provider.resolveFastModeSupport
                  ? registered.pluginId
                  : undefined,
                resolveFastModeSupport:
                  registered?.provider.resolveFastModeSupport ?? policy?.resolveFastModeSupport,
                resolveServiceTiers:
                  registered?.provider.resolveServiceTiers ?? policy?.resolveServiceTiers,
              },
            ] as const;
          },
        ),
      ),
  );
  const catalog = {
    answers: new Map<string, FastModeAnswer>(),
    isCurrent: params.isCurrent ?? (() => true),
    refresh(pluginId: string) {
      let changed = false;
      for (const answer of this.answers.values()) {
        if (answer.pluginId !== pluginId) {
          continue;
        }
        try {
          const support = answer.resolve();
          changed ||= support !== answer.support;
          answer.support = support;
        } catch {
          continue;
        }
      }
      return changed;
    },
  };
  const answerFastMode = (
    pluginId: string,
    context: ProviderFastModePolicyContext,
    resolve: () => boolean | undefined,
  ): Readonly<FastModeAnswer> => {
    if (catalog.answers.size === 0) {
      trackFastModeCatalog(catalog);
    }
    const key = JSON.stringify(context);
    const answer = catalog.answers.get(key) ?? { pluginId, resolve, support: resolve() };
    catalog.answers.set(key, answer);
    return answer;
  };
  const prepare = (
    entry: ModelCatalogEntry,
    evaluation: ModelAuthAvailabilityEvaluation,
    runtimeId?: string,
  ): (() => ModelSpeedPolicy) => {
    const policy = policies.get(normalizeProviderId(entry.provider));
    if (!policy) {
      return () => ({});
    }
    const route = evaluation.selectedRoute ?? entry;
    if (!policy.resolveFastModeSupport && !policy.resolveServiceTiers) {
      const recovery = {
        supportsFastMode: undefined,
        serviceTiers: undefined,
        supportsServiceTierRecovery:
          (runtimeId ?? entry.nativeRuntime) === "openclaw" &&
          supportsNativeOpenAIResponsesEndpoint({
            provider: entry.provider,
            api: route.api ?? "",
            baseUrl: route.baseUrl,
          }),
      };
      return () => recovery;
    }
    const { defaultParams, modelParams, agentModelParams, agentParams } =
      resolveModelExtraParamSources({
        config: params.cfg,
        provider: entry.provider,
        modelId: entry.id,
        agentId: params.agentId,
      });
    const context: ProviderFastModePolicyContext = {
      provider: entry.provider,
      modelId: entry.id,
      api: route.api,
      baseUrl: route.baseUrl,
      authMode: evaluation.selectedAuthMode,
      runtimeId: runtimeId ?? entry.nativeRuntime,
      supportedServiceTiers: entry.compat?.supportedServiceTiers,
      modelParams: entry.params,
      params: Object.assign({}, defaultParams, modelParams, agentModelParams, agentParams),
      requestCapabilities: resolveProviderFastModeRequestCapabilities({
        provider: entry.provider,
        api: route.api,
        baseUrl: route.baseUrl,
        providerMetadataOwners: params.metadataSnapshot.owners,
      }),
    };
    const stable = {
      serviceTiers: policy.resolveServiceTiers?.(context),
      supportsServiceTierRecovery:
        context.runtimeId === "openclaw" &&
        supportsNativeOpenAIResponsesEndpoint({
          provider: entry.provider,
          api: route.api ?? "",
          baseUrl: route.baseUrl,
        }),
    };
    const resolveFastMode = () => policy.resolveFastModeSupport?.(context);
    const answer = policy.fastModePluginId
      ? answerFastMode(policy.fastModePluginId, context, resolveFastMode)
      : { support: resolveFastMode() };
    let current: ModelSpeedPolicy = { supportsFastMode: answer.support, ...stable };
    return () => {
      if (current.supportsFastMode !== answer.support) {
        current = { ...current, supportsFastMode: answer.support };
      }
      return current;
    };
  };
  const prepared = new WeakMap<
    ModelCatalogEntry,
    Array<{
      api: string | undefined;
      baseUrl: string | undefined;
      authMode: string | undefined;
      runtimeId: string | undefined;
      read: ReturnType<typeof prepare>;
    }>
  >();
  return (
    entry: ModelCatalogEntry,
    evaluation: ModelAuthAvailabilityEvaluation,
    runtimeId = entry.nativeRuntime,
  ): ModelSpeedPolicy => {
    if (evaluation.routeResolution !== null && !evaluation.selectedRoute) {
      return {};
    }
    const { api, baseUrl } = evaluation.selectedRoute ?? entry;
    const authMode = evaluation.selectedAuthMode;
    const variants = prepared.get(entry) ?? [];
    const existing = variants.find(
      (variant) =>
        variant.api === api &&
        variant.baseUrl === baseUrl &&
        variant.authMode === authMode &&
        variant.runtimeId === runtimeId,
    );
    if (existing) {
      return existing.read();
    }
    const read = prepare(entry, evaluation, runtimeId);
    variants.push({ api, baseUrl, authMode, runtimeId, read });
    prepared.set(entry, variants);
    return read();
  };
}

export function buildModelSpeedPolicyContext(params: {
  provider: string;
  model: Model;
  runtimeId: string;
  params: Record<string, unknown>;
}): ProviderFastModePolicyContext {
  const { provider, model } = params;
  return {
    provider,
    modelId: model.id,
    api: model.api,
    baseUrl: model.baseUrl,
    runtimeId: params.runtimeId,
    params: params.params,
    requestCapabilities:
      getModelProviderRequestRouteFacts(model)?.capabilities ??
      resolveProviderRequestCapabilities({
        provider,
        modelId: model.id,
        api: model.api,
        baseUrl: model.baseUrl,
      }),
  };
}

export function resolveUltrafastFallback(params: {
  config?: OpenClawConfig;
  model: Model;
  runtimeId: string;
  params: Record<string, unknown>;
  authMode?: string;
}): UltrafastFallback | undefined {
  const { model } = params;
  if ((params.params.serviceTier ?? params.params.service_tier) !== undefined) {
    return undefined;
  }
  const policy = resolveProviderPolicySurface(model.provider, { config: params.config });
  if (!policy?.resolveServiceTiers) {
    return undefined;
  }
  const context: ProviderFastModePolicyContext = {
    ...buildModelSpeedPolicyContext({ ...params, provider: model.provider }),
    authMode: params.authMode,
    modelParams: model.params,
    supportedServiceTiers:
      model.compat && "supportedServiceTiers" in model.compat
        ? model.compat.supportedServiceTiers
        : undefined,
  };
  const tiers = policy.resolveServiceTiers(context);
  if (!tiers || tiers.includes("ultrafast")) {
    return undefined;
  }
  return tiers.includes("priority") && policy.resolveFastModeSupport?.(context) !== false
    ? "fast"
    : "standard";
}
