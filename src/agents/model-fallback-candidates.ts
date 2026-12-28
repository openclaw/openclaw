import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasUtilityModelSeparationMigrationMarker } from "../config/utility-model-separation-migration.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolvePluginControlPlaneFingerprint } from "../plugins/plugin-control-plane-context.js";
import {
  getActivePluginRegistryWorkspaceDirFromState,
  getPluginRegistryState,
} from "../plugins/runtime-state.js";
import { getPluginRegistryForContext } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { resolveAgentConfig, resolveAgentModelConfigForRuntime } from "./agent-scope-config.js";
import { resolveContextTokensForModelFromCache } from "./context-resolution.js";
import { extractObservedOverflowTokenCount } from "./embedded-agent-helpers/context-overflow-observation.js";
import { isFailoverError } from "./failover/error.js";
import {
  resolveFallbackCandidatesUncached,
  type ModelCandidateChainParams,
} from "./model-fallback-routes.js";
import type { ModelCandidate, ModelFallbackCandidate } from "./model-fallback.types.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

export { resolveImageFallbackCandidates } from "./model-fallback-routes.js";

const MAX_FALLBACK_CANDIDATE_CACHE_ENTRIES = 256;
const fallbackCandidateCache = new Map<string, ModelFallbackCandidate[]>();
const fallbackContextIds = new WeakMap<object, number>();
let nextFallbackContextId = 0;

export function preferContextFitFallbackCandidates(params: {
  candidates: ModelFallbackCandidate[];
  failedIndex: number;
  error: unknown;
  cfg: OpenClawConfig | undefined;
}): ModelFallbackCandidate[] {
  if (
    !isFailoverError(params.error) ||
    params.error.reason !== "context_overflow" ||
    params.error.requestSizeCeiling
  ) {
    return params.candidates;
  }
  const failedCandidate = params.candidates[params.failedIndex];
  if (!failedCandidate) {
    return params.candidates;
  }
  const contextTokens = (candidate: ModelCandidate) =>
    resolveContextTokensForModelFromCache({
      cfg: params.cfg,
      ...candidate,
      allowUnscopedModelLookup: false,
    });
  const failedTokens = contextTokens(failedCandidate);
  const requiredTokens =
    extractObservedOverflowTokenCount(params.error.rawError ?? params.error.message) ??
    (failedTokens === undefined ? undefined : failedTokens + 1);
  if (requiredTokens === undefined) {
    return params.candidates;
  }
  const remaining = params.candidates
    .slice(params.failedIndex + 1)
    .map((candidate) => ({ candidate, fits: (contextTokens(candidate) ?? 0) >= requiredTokens }))
    .toSorted((left, right) => Number(right.fits) - Number(left.fits))
    .map(({ candidate }) => candidate);
  return [...params.candidates.slice(0, params.failedIndex + 1), ...remaining];
}

export function resolveModelCandidateChain(
  params: ModelCandidateChainParams,
): ModelFallbackCandidate[] {
  const { cacheKey, manifestPlugins } = resolveFallbackCandidateContext(params);
  const cached = cacheKey ? fallbackCandidateCache.get(cacheKey) : undefined;
  if (cached) {
    return cached;
  }
  const candidates = resolveFallbackCandidatesUncached({ ...params, manifestPlugins });
  if (cacheKey) {
    fallbackCandidateCache.set(cacheKey, candidates);
    pruneMapToMaxSize(fallbackCandidateCache, MAX_FALLBACK_CANDIDATE_CACHE_ENTRIES);
  }
  return candidates;
}

function getFallbackContextId(value: object): number {
  const existing = fallbackContextIds.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextFallbackContextId++;
  fallbackContextIds.set(value, id);
  return id;
}

function resolveFallbackCandidateContext(params: ModelCandidateChainParams) {
  if (params.manifestPlugins !== undefined) {
    return { cacheKey: null, manifestPlugins: params.manifestPlugins };
  }
  const workspaceDir = getActivePluginRegistryWorkspaceDirFromState();
  const env = process.env;
  const pluginMetadata = getCurrentPluginMetadataSnapshot({
    env,
    workspaceDir,
    allowWorkspaceScopedSnapshot: true,
  });
  const providerLoadMetadata = getCurrentPluginMetadataSnapshot({
    config: params.cfg,
    env,
    workspaceDir,
    allowWorkspaceScopedSnapshot: true,
    requireDefaultDiscoveryContext: params.cfg === undefined,
  });
  const registryState = getPluginRegistryState();
  if (registryState?.registrationContext) {
    return { cacheKey: null, manifestPlugins: providerLoadMetadata };
  }
  const registry = getPluginRuntimeGenerationRegistry() ?? getPluginRegistryForContext();
  const agentConfig =
    params.cfg && params.agentId ? resolveAgentConfig(params.cfg, params.agentId) : undefined;
  const cacheKey = JSON.stringify({
    agentId: params.agentId,
    agentModel: resolveAgentModelConfigForRuntime(agentConfig),
    agentModels: agentConfig?.models,
    provider: params.provider,
    model: params.model,
    requestedRouteResolution: params.requestedRouteResolution,
    requestedProfileId: params.requestedProfileId,
    allowPluginNormalization: params.allowPluginNormalization,
    fallbacksOverride: params.fallbacksOverride,
    agentsDefaultsModel: params.cfg?.agents?.defaults?.model,
    agentsDefaultsModels: params.cfg?.agents?.defaults?.models,
    utilityModel: params.cfg ? readUtilityModelSetting(params.cfg, params.agentId) : undefined,
    utilityModelSeparation: hasUtilityModelSeparationMigrationMarker(params.cfg),
    modelProviders: resolveFallbackCandidateModelProviderCacheParts(params.cfg),
    pluginControlPlane: resolvePluginControlPlaneFingerprint({
      config: params.cfg,
      env,
      workspaceDir,
    }),
    pluginMetadataFingerprint: pluginMetadata?.configFingerprint ?? null,
    pluginMetadataIdentity: pluginMetadata ? getFallbackContextId(pluginMetadata) : null,
    normalizationMetadataIdentity: providerLoadMetadata
      ? getFallbackContextId(providerLoadMetadata)
      : null,
    pluginRegistryIdentity: registry ? getFallbackContextId(registry) : null,
    pluginRegistryKey: registryState?.key ?? null,
    pluginRegistryVersion: registryState?.activeVersion ?? null,
    pluginWorkspaceDir: workspaceDir ?? null,
  });
  return { cacheKey, manifestPlugins: providerLoadMetadata };
}

function resolveFallbackCandidateModelProviderCacheParts(cfg: OpenClawConfig | undefined): unknown {
  const providers = cfg?.models?.providers;
  if (!providers) {
    return undefined;
  }
  return Object.entries(providers).map(([providerId, providerConfig]) => ({
    providerId,
    api: providerConfig.api,
    models: providerConfig.models?.map((entry) => entry.id) ?? [],
  }));
}
