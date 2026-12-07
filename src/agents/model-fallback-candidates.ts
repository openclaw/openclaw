import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
/** Resolves ordered model and image fallback candidate chains. */
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryThinkingValue,
  resolveAgentModelPrimaryValue,
  type AgentModelChainEntry,
} from "../config/model-input.js";
import type { AgentThinkingLevel } from "../config/types.agent-defaults.js";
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
import {
  type ModelManifestNormalizationContext,
  modelKey,
  normalizeProviderId,
} from "./model-ref-shared.js";
import { normalizeModelRef } from "./model-selection-normalize.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelFallbackEntries,
  resolveConfiguredModelRef,
  resolveModelAliasFromPair,
  resolveModelRefFromString,
} from "./model-selection-resolve.js";
import { normalizeProviderModelIdWithRuntime } from "./provider-model-normalization.runtime.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

const MAX_FALLBACK_CANDIDATE_CACHE_ENTRIES = 256;
const fallbackCandidateCache = new Map<string, ModelFallbackCandidate[]>();
const fallbackContextIds = new WeakMap<object, number>();
let nextFallbackContextId = 0;
const log = createSubsystemLogger("model-selection");

/** Prefer known headroom without dropping operator-selected models with incomplete metadata. */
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
  // Without provider counts, a larger window is a preference, not a guarantee of fit.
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
  /** The requested route; omitted parts use the configured primary. */
  provider?: string;
  model?: string;
  /** An explicit list, including empty, replaces the configured model fallbacks. */
  fallbacksOverride?: string[];
  requestedRouteResolution?: ModelFallbackRouteResolution;
  /** Pure admission planning may use manifest policy without entering provider runtime hooks. */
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
    thinking?: AgentThinkingLevel,
  ) => {
    if (!candidate.provider || !candidate.model) {
      return;
    }
    // The auth profile is part of the identity: the same model on two accounts
    // is two candidates, and a plain repeat still deduplicates. An explicit
    // `@profile` fallback carries the account as `configuredFallbackProfileId`.
    const key = JSON.stringify([
      candidate.provider,
      candidate.model,
      candidate.profile?.trim() || configuredFallbackProfileId?.trim() || null,
    ]);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push({
      ...candidate,
      routeOrigin,
      routeResolution,
      ...(configuredFallbackProfileId ? { configuredFallbackProfileId } : {}),
      ...(thinking ? { thinking } : {}),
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
    const resolved = resolveModelRefFromString({
      cfg: params.cfg,
      raw,
      defaultProvider,
      aliasIndex,
      manifestPlugins: params.manifestPlugins,
    });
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
    // Explicitly configured image fallbacks should remain reachable even when a
    // model allowlist is present.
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
  // register() can add provider hooks between lookups in the same growing registry.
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
    // Fingerprints omit executable hooks and narrowed metadata views. Weak ids
    // isolate both without retaining retired registries or growing the cache bound.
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

type ConfiguredPrimaryEntry = { thinking?: AgentThinkingLevel; profile?: string };

/** The reasoning level and named account authored on the agent's (or default's) primary. */
function resolveConfiguredPrimaryEntry(
  cfg: OpenClawConfig,
  agentId: string | undefined,
): ConfiguredPrimaryEntry {
  const agentModel = agentId
    ? resolveAgentModelConfigForRuntime(resolveAgentConfig(cfg, agentId))
    : undefined;
  // An authored agent primary owns its level and account; only an inherited primary
  // uses the defaults'. A missing primary yields no entry facts at all.
  const authoredPrimary = resolveAgentModelPrimaryValue(agentModel);
  const raw = authoredPrimary ?? resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  if (!raw) {
    return {};
  }
  const { profile } = splitTrailingAuthProfile(raw);
  const thinking = resolveAgentModelPrimaryThinkingValue(
    authoredPrimary ? agentModel : cfg.agents?.defaults?.model,
  );
  return {
    ...(thinking ? { thinking } : {}),
    ...(profile ? { profile } : {}),
  };
}

function resolveFallbackCandidatesUncached(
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
  // No requested and no configured model leaves only the configured fallbacks.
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
  const configuredPrimaryEntry =
    params.cfg && params.fallbacksOverride === undefined
      ? resolveConfiguredPrimaryEntry(params.cfg, params.agentId)
      : {};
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
    let requestedCandidate: ModelCandidate = normalizedPrimary;
    const exactRequestedRouteConfigured =
      hasExactConfiguredProviderModel({
        cfg: params.cfg,
        provider: normalizedPrimary.provider,
        model: normalizedPrimary.model,
      }) || aliasIndex.byKey.has(modelKey(normalizedPrimary.provider, normalizedPrimary.model));
    // Persisted legacy pairs may still contain aliases. Prepared routes already
    // own their provider, so reparsing them can silently select another route.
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
    // The configured primary's reasoning level and named account belong to the primary
    // attempt; the route runs as the requested candidate when no explicit model was asked for.
    const requestedIsConfiguredPrimary = Boolean(
      primary?.provider &&
      primary.model &&
      modelKey(requestedCandidate.provider, requestedCandidate.model) ===
        modelKey(primary.provider, primary.model),
    );
    if (requestedIsConfiguredPrimary && configuredPrimaryEntry.profile) {
      requestedCandidate = { ...requestedCandidate, profile: configuredPrimaryEntry.profile };
    }
    addCandidate(
      requestedCandidate,
      "requested",
      params.manifestPlugins !== undefined ? "resolved" : requestedRouteResolution,
      undefined,
      requestedIsConfiguredPrimary ? configuredPrimaryEntry.thinking : undefined,
    );
  }

  const modelFallbackEntries: AgentModelChainEntry[] =
    params.fallbacksOverride !== undefined
      ? params.fallbacksOverride.map((model): AgentModelChainEntry => ({ model }))
      : params.cfg
        ? resolveConfiguredModelFallbackEntries({ cfg: params.cfg, agentId: params.agentId })
        : [];
  for (const entry of modelFallbackEntries) {
    const raw = entry.model;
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
    // Fallbacks are explicit user intent; do not silently filter them by the
    // model allowlist. An explicit `@profile` and reasoning level travel with the candidate.
    addCandidate(
      resolved.ref,
      "configured-fallback",
      "resolved",
      splitTrailingAuthProfile(raw).profile,
      entry.thinking,
    );
  }

  if (params.fallbacksOverride === undefined && primary?.provider && primary.model) {
    // Primary resolution owns static normalization; refine only through its runtime hook.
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
    addCandidate(
      configuredPrimaryEntry.profile
        ? { ...primary, model, profile: configuredPrimaryEntry.profile }
        : { ...primary, model },
      "configured-primary",
      "resolved",
      undefined,
      configuredPrimaryEntry.thinking,
    );
  }
  return candidates;
}
