import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { resolveAgentModelFallbackValues } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  allowsPluginModelNormalization,
  hasExactConfiguredProviderModel,
} from "./configured-provider-model.js";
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
  resolveConfiguredModelFallbacks,
  resolveFallbackModelSelection,
  resolveImageModelSelection,
  resolveModelAliasFromPair,
  resolveModelRefFromString,
} from "./model-selection-resolve.js";
import { normalizeProviderModelIdWithRuntime } from "./provider-model-normalization.runtime.js";

const log = createSubsystemLogger("model-selection");

export type ModelCandidateChainParams = ModelManifestNormalizationContext & {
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

type ImageRouteParams = {
  cfg: OpenClawConfig | undefined;
  modelOverride?: string;
} & ModelManifestNormalizationContext;

function collectImageCandidates(
  params: ImageRouteParams,
  includePrimary: boolean,
): ModelFallbackCandidate[] {
  const { primary, defaultProvider, aliasIndex } = resolveImageModelSelection(params);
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
  } else if (includePrimary && primary?.trim()) {
    addRaw(primary, "configured-primary");
  }

  const imageFallbacks = resolveAgentModelFallbackValues(params.cfg?.agents?.defaults?.imageModel);
  for (const raw of imageFallbacks) {
    addRaw(raw, "configured-fallback");
  }
  return candidates;
}

export function resolveImageFallbackCandidates(params: ImageRouteParams) {
  return collectImageCandidates(params, true);
}

export function resolveIndependentImageRetries(params: Omit<ImageRouteParams, "modelOverride">) {
  return collectImageCandidates(params, false);
}

export function resolveFallbackCandidatesUncached(
  params: ModelCandidateChainParams,
): ModelFallbackCandidate[] {
  const selection = resolveFallbackModelSelection(params);
  const { primary, defaultProvider, aliasIndex, allowPluginModelAliases } = selection;
  const providerRaw = normalizeOptionalString(params.provider) || defaultProvider;
  const modelRaw = normalizeOptionalString(params.model) || primary?.model;
  const requestedRouteResolution = params.requestedRouteResolution ?? "raw";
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

  appendFallbackRoutes(params, selection, addCandidate);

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

function appendFallbackRoutes(
  params: ModelCandidateChainParams,
  selection: ReturnType<typeof resolveFallbackModelSelection>,
  addCandidate: ReturnType<typeof createModelCandidateCollector>["addCandidate"],
) {
  const { defaultProvider, aliasIndex, allowPluginModelAliases } = selection;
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
}

export function resolveIndependentFallbackRoutes(params: ModelCandidateChainParams) {
  const { candidates, addCandidate } = createModelCandidateCollector();
  appendFallbackRoutes(params, resolveFallbackModelSelection(params), addCandidate);
  return candidates;
}
