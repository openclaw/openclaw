import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import { hasSessionAutoModelSelection } from "../config/sessions/model-override-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentConfig } from "./agent-scope.js";
import type { ModelRef } from "./model-ref-shared.js";
import { resolveConfiguredModelFallbacks } from "./model-selection-resolve.js";
import {
  createModelVisibilityPolicyWithFallbacks,
  type ModelVisibilityPolicy,
} from "./model-selection-shared.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

export const RUNTIME_MODEL_VISIBILITY_NORMALIZATION = {
  allowManifestNormalization: true,
  allowPluginNormalization: true,
} as const;

export function resolveAdditionalConfiguredModelRefs(params: {
  cfg: OpenClawConfig;
  agentId?: string;
}): string[] {
  const defaults = params.cfg.agents?.defaults;
  const agent = params.agentId ? resolveAgentConfig(params.cfg, params.agentId) : undefined;
  const utility = readUtilityModelSetting(params.cfg, params.agentId);
  return [
    resolveAgentModelPrimaryValue(defaults?.model),
    ...resolveAgentModelFallbackValues(defaults?.model),
    resolveAgentModelPrimaryValue(agent?.model),
    ...resolveAgentModelFallbackValues(agent?.model),
    ...(utility.kind === "explicit" ? [utility.modelRef] : []),
    ...(utility.kind !== "disabled" ? utility.fallbacks : []),
    resolveAgentModelPrimaryValue(defaults?.imageModel),
    ...resolveAgentModelFallbackValues(defaults?.imageModel),
    resolveAgentModelPrimaryValue(defaults?.pdfModel),
    ...resolveAgentModelFallbackValues(defaults?.pdfModel),
  ].filter((ref): ref is string => typeof ref === "string");
}

export function createModelVisibilityPolicy(
  params: Omit<
    Parameters<typeof createModelVisibilityPolicyWithFallbacks>[0],
    "fallbackModels" | "additionalConfiguredModelRefs"
  >,
): ModelVisibilityPolicy {
  return createModelVisibilityPolicyWithFallbacks({
    ...params,
    fallbackModels: resolveConfiguredModelFallbacks(params),
    additionalConfiguredModelRefs: resolveAdditionalConfiguredModelRefs(params),
    allowManifestNormalization: params.allowManifestNormalization ?? false,
    allowPluginNormalization: params.allowPluginNormalization ?? false,
  });
}

export function needsSelectionCatalog(
  visibility: ModelVisibilityPolicy,
  primary: ModelRef | undefined,
) {
  return (
    !visibility.allowAny &&
    visibility.hasProviderWildcards &&
    (!primary || !visibility.allowsByWildcard(primary))
  );
}

export function allowsStoredModelOverride(
  visibility: ModelVisibilityPolicy,
  model: ModelRef,
  directEntry: Parameters<typeof hasSessionAutoModelSelection>[0],
) {
  return (
    visibility.allows(model) ||
    (hasSessionAutoModelSelection(directEntry) &&
      directEntry?.modelOverride?.trim() === model.model &&
      (!directEntry.providerOverride?.trim() ||
        normalizeProviderId(directEntry.providerOverride) === normalizeProviderId(model.provider)))
  );
}

export function resolveStoredModelReset(params: {
  visibility: ModelVisibilityPolicy;
  model: ModelRef;
  entry?: Parameters<typeof hasSessionAutoModelSelection>[0];
  locked?: boolean;
  stale?: boolean;
  authoritative: boolean;
}): "keep" | "defer" | "reset" {
  if (
    params.locked ||
    (!params.stale && allowsStoredModelOverride(params.visibility, params.model, params.entry))
  ) {
    return "keep";
  }
  return params.stale || params.authoritative ? "reset" : "defer";
}

export type { ModelVisibilityPolicy };
