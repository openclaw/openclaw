import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasUtilityModelSeparationMigrationMarker } from "../config/utility-model-separation-migration.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolvePluginControlPlaneFingerprint } from "../plugins/plugin-control-plane-context.js";
import {
  getActivePluginRegistryWorkspaceDirFromState,
  getPluginRegistryState,
} from "../plugins/runtime-state.js";
import { getPluginRegistryForContext } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { resolveAgentConfig, resolveAgentModelConfigForRuntime } from "./agent-scope-config.js";
import { findConfiguredImageModelRefs } from "./configured-image-model-refs.js";
import {
  allowsPluginModelNormalization,
  hasExactConfiguredProviderModel,
} from "./configured-provider-model.js";
import { resolveContextTokensForModelFromCache } from "./context-resolution.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { extractObservedOverflowTokenCount } from "./embedded-agent-helpers/context-overflow-observation.js";
import { isFailoverError } from "./failover/error.js";
import type {
  ModelCandidate,
  ModelFallbackCandidate,
  ModelFallbackRouteOrigin,
  ModelFallbackRouteResolution,
} from "./model-fallback.types.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { type ModelManifestNormalizationContext, normalizeProviderId } from "./model-ref-shared.js";
import { normalizeModelRef } from "./model-selection-normalize.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelFallbacks,
  resolveConfiguredModelRef,
  resolveModelAliasFromPair,
  resolveModelRefFromString,
} from "./model-selection-resolve.js";
import { resolveConfiguredOpenRouterCompatAlias } from "./model-selection-shared.js";
import { normalizeProviderModelIdWithRuntime } from "./provider-model-normalization.runtime.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

const MAX_FALLBACK_CANDIDATE_CACHE_ENTRIES = 256;
const fallbackCandidateCache = new Map<string, ModelFallbackCandidate[]>();
const fallbackContextIds = new WeakMap<object, number>();
let nextFallbackContextId = 0;
const log = createSubsystemLogger("model-selection");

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

type ModelCandidateChainParams = ModelManifestNormalizationContext & {
  cfg: OpenClawConfig | undefined;
  agentId?: string;
  provider?: string;
  model?: string;
  fallbacksOverride?: string[];
  requestedRouteResolution?: ModelFallbackRouteResolution;
  allowPluginNormalization?: boolean;
};

function createModelCandidateCollector() {
  const seen = new Set<string>();
  const candidates: ModelFallbackCandidate[] = [];

  const addCandidate = (
    candidate: ModelCandidate,
    routeOrigin: ModelFallbackRouteOrigin,
    routeResolution: ModelFallbackRouteResolution,
    configuredFallbackProfileId?: string,
  ) => {
    if (!candidate.provider || !candidate.model) {
      return;
    }
    const key = JSON.stringify([candidate.provider, candidate.model, configuredFallbackProfileId]);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push({
      ...candidate,
      routeOrigin,
      routeResolution,
      ...(configuredFallbackProfileId ? { configuredFallbackProfileId } : {}),
    });
  };

  return {
    candidates,
    addCandidate,
  };
}

export function resolveImageFallbackCandidates(
  params: {
    cfg: OpenClawConfig | undefined;
    modelOverride?: string;
  } & ModelManifestNormalizationContext,
): ModelFallbackCandidate[] {
  const primary = resolveAgentModelPrimaryValue(params.cfg?.agents?.defaults?.imageModel);
  let defaultProvider = DEFAULT_PROVIDER;
  if (primary?.trim()) {
    const primaryAliasIndex = buildModelAliasIndex({
      cfg: params.cfg ?? {},
      defaultProvider: DEFAULT_PROVIDER,
      manifestPlugins: params.manifestPlugins,
    });
    const resolvedPrimary = resolveModelRefFromString({
      cfg: params.cfg,
      raw: primary,
      defaultProvider: DEFAULT_PROVIDER,
      aliasIndex: primaryAliasIndex,
      manifestPlugins: params.manifestPlugins,
    });
    defaultProvider = resolvedPrimary?.ref.provider || DEFAULT_PROVIDER;
  }
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider,
    manifestPlugins: params.manifestPlugins,
  });
  const { candidates, addCandidate } = createModelCandidateCollector();

  const addRaw = (raw: string, routeOrigin: ModelFallbackRouteOrigin) => {
    const selection = {
      cfg: params.cfg,
      raw,
      defaultProvider,
      aliasIndex,
      manifestPlugins: params.manifestPlugins,
    };
    let resolved = resolveModelRefFromString(selection);
    if (
      routeOrigin !== "requested" &&
      resolved &&
      !resolved.alias &&
      !raw.includes("/") &&
      !resolveConfiguredOpenRouterCompatAlias(selection)
    ) {
      const matches = findConfiguredImageModelRefs({ cfg: params.cfg, ref: raw });
      if (matches.length === 1 && matches[0]) {
        resolved = resolveModelRefFromString({ ...selection, raw: matches[0] });
      }
    }
    if (!resolved) {
      log.warn(
        `Unresolved image model "${sanitizeForLog(raw)}"; skipped ${routeOrigin} candidate.`,
      );
      return;
    }
    addCandidate(resolved.ref, routeOrigin, "resolved");
  };

  if (params.modelOverride?.trim()) {
    addRaw(params.modelOverride, "requested");
  } else if (primary?.trim()) {
    addRaw(primary, "configured-primary");
  }

  const imageFallbacks = resolveAgentModelFallbackValues(params.cfg?.agents?.defaults?.imageModel);
  for (const raw of imageFallbacks) {
    addRaw(raw, "configured-fallback");
  }
  return candidates;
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

export function resolveFallbackCandidatesUncached(
  params: ModelCandidateChainParams,
): ModelFallbackCandidate[] {
  const primary = params.cfg
    ? resolveConfiguredModelRef({
        cfg: params.cfg,
        agentId: params.agentId,
        defaultProvider: DEFAULT_PROVIDER,
        allowPluginNormalization: false,
        manifestPlugins: params.manifestPlugins,
      })
    : undefined;
  const defaultProvider = primary?.provider ?? DEFAULT_PROVIDER;
  const providerRaw = normalizeOptionalString(params.provider) || defaultProvider;
  const modelRaw = normalizeOptionalString(params.model) || primary?.model;
  const allowPluginModelAliases =
    params.allowPluginNormalization !== false && params.cfg?.plugins?.enabled !== false;
  const requestedRouteResolution = params.requestedRouteResolution ?? "raw";
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    agentId: params.agentId,
    defaultProvider,
    allowPluginNormalization: allowPluginModelAliases,
    manifestPlugins: params.manifestPlugins,
  });
  const { candidates, addCandidate } = createModelCandidateCollector();
  if (modelRaw) {
    const normalizedPrimary =
      requestedRouteResolution === "resolved"
        ? { provider: normalizeProviderId(providerRaw), model: modelRaw }
        : normalizeModelRef(providerRaw, modelRaw, {
            cfg: params.cfg,
            allowPluginNormalization:
              params.allowPluginNormalization !== false &&
              allowsPluginModelNormalization({
                cfg: params.cfg,
                provider: providerRaw,
                model: modelRaw,
              }),
            manifestPlugins: params.manifestPlugins,
          });
    let requestedCandidate = normalizedPrimary;
    const exactRequestedRouteConfigured =
      hasExactConfiguredProviderModel({
        cfg: params.cfg,
        provider: normalizedPrimary.provider,
        model: normalizedPrimary.model,
      }) ||
      aliasIndex.byKey.has(
        buildModelCatalogRef(normalizedPrimary.provider, normalizedPrimary.model),
      );
    if (requestedRouteResolution === "raw" && !exactRequestedRouteConfigured) {
      requestedCandidate =
        resolveModelAliasFromPair({
          cfg: params.cfg,
          agentId: params.agentId,
          provider: providerRaw,
          model: modelRaw,
          defaultProvider,
          aliasIndex,
          allowPluginNormalization:
            params.allowPluginNormalization !== false &&
            allowsPluginModelNormalization({
              cfg: params.cfg,
              provider: providerRaw,
              model: modelRaw,
            }),
          manifestPlugins: params.manifestPlugins,
        }) ?? normalizedPrimary;
    }
    addCandidate(
      requestedCandidate,
      "requested",
      params.manifestPlugins !== undefined ? "resolved" : requestedRouteResolution,
    );
  }

  const modelFallbacks =
    params.fallbacksOverride !== undefined
      ? params.fallbacksOverride
      : params.cfg
        ? resolveConfiguredModelFallbacks({ cfg: params.cfg, agentId: params.agentId })
        : [];
  for (const raw of modelFallbacks) {
    const resolved = resolveModelRefFromString({
      cfg: params.cfg,
      agentId: params.agentId,
      raw,
      defaultProvider,
      aliasIndex,
      allowPluginNormalization: allowPluginModelAliases,
      manifestPlugins: params.manifestPlugins,
    });
    if (!resolved) {
      continue;
    }
    addCandidate(
      resolved.ref,
      "configured-fallback",
      "resolved",
      splitTrailingAuthProfile(raw).profile,
    );
  }

  if (params.fallbacksOverride === undefined && primary?.provider && primary.model) {
    let model = primary.model;
    if (
      allowPluginModelAliases &&
      allowsPluginModelNormalization({ cfg: params.cfg, ...primary })
    ) {
      model =
        normalizeProviderModelIdWithRuntime({
          provider: primary.provider,
          context: { provider: primary.provider, modelId: model },
        }) ?? model;
    }
    addCandidate({ ...primary, model }, "configured-primary", "resolved");
  }
  return candidates;
}
