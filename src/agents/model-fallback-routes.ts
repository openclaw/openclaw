import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  allowsPluginModelNormalization,
  hasExactConfiguredProviderModel,
} from "./configured-provider-model.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import {
  findConfiguredImageModelRefs,
  resolveConfiguredImageModelRefs,
} from "./image-model-config.js";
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
  resolveFallbackModelSelection,
  resolveModelAliasFromPair,
  resolveModelRefFromString,
} from "./model-selection-resolve.js";
import { resolveConfiguredOpenRouterCompatAlias } from "./model-selection-shared.js";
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

function collectImageCandidates(params: ImageRouteParams, independentRetries: boolean) {
  const primary = resolveAgentModelPrimaryValue(params.cfg?.agents?.defaults?.imageModel);
  let defaultProvider = DEFAULT_PROVIDER;
  let aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider,
    manifestPlugins: params.manifestPlugins,
  });
  const { candidates, addCandidate } = createModelCandidateCollector();

  const resolve = (raw: string, routeOrigin?: ModelFallbackRouteOrigin) => {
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
      if (matches.length > 1) {
        resolved = null;
      } else if (matches[0]) {
        resolved = resolveModelRefFromString({ ...selection, raw: matches[0] });
      }
    }
    if (!resolved) {
      if (routeOrigin) {
        log.warn(
          `Unresolved image model "${sanitizeForLog(raw)}"; skipped ${routeOrigin} candidate.`,
        );
      }
      return undefined;
    }
    return resolved.ref;
  };
  if (primary?.trim()) {
    defaultProvider = resolve(primary)?.provider ?? DEFAULT_PROVIDER;
    aliasIndex = buildModelAliasIndex({
      cfg: params.cfg ?? {},
      defaultProvider,
      manifestPlugins: params.manifestPlugins,
    });
  }
  const requested = params.modelOverride?.trim();
  const origin = requested ? "requested" : "configured-primary";
  const start = requested || primary?.trim();
  const first = start ? resolve(start, origin) : undefined;
  if (first && !independentRetries) {
    addCandidate(first, origin, "resolved");
  }
  for (const raw of resolveAgentModelFallbackValues(params.cfg?.agents?.defaults?.imageModel)) {
    const ref = resolve(raw, "configured-fallback");
    if (ref) {
      addCandidate(ref, "configured-fallback", "resolved");
    }
  }
  return { first, candidates };
}

export function resolveImageFallbackCandidates(params: ImageRouteParams): ModelFallbackCandidate[] {
  return collectImageCandidates(params, false).candidates;
}

export const imageRouteKeys = ["imageModel", "pdfModel"] as const;

export function configuredImageRoutes(cfg: OpenClawConfig) {
  return imageRouteKeys.map((key) => {
    const model = cfg.agents?.defaults?.[key];
    if (!model) {
      return undefined;
    }
    const imageModel = resolveConfiguredImageModelRefs({
      cfg,
      imageModelConfig: typeof model === "string" ? { primary: model } : model,
    });
    const effective = {
      ...cfg,
      agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, imageModel } },
    };
    return collectImageCandidates({ cfg: effective }, true);
  });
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
