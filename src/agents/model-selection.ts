import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import type { ModelFallbackRouteResolution } from "./model-fallback.types.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import {
  type ModelManifestNormalizationContext,
  type ModelRef,
  modelKey,
} from "./model-ref-shared.js";
import {
  appendAuthProfileSuffix,
  formatNoModelConfiguredMessage,
  resolveSubagentSpawnModelSelection,
  resolveConfiguredSubagentSpawnModelSelection,
  NO_MODEL_CONFIGURED_MESSAGE,
  requireDefaultModelForAgent,
  resolveDefaultModelForAgent,
  resolveSubagentConfiguredModelSelection,
} from "./model-selection-config.js";
import { parseModelRef } from "./model-selection-normalize.js";
import { resolvePersistedOverrideModelRef } from "./model-selection-persisted.js";
import { resolveModelRefFromString, type ModelAliasIndex } from "./model-selection-shared.js";
export {
  resolveAllowedModelRefCore as resolveAllowedModelRef,
  resolveModelAliasFromPair,
} from "./model-selection-resolve.js";
export { buildAllowedModelSet } from "./model-selection-shared.js";
export {
  resolveThinkingDefault,
  resolveThinkingDefaultWithRuntimeCatalogCore,
} from "./model-thinking-default.js";

export type { ModelAliasIndex, ModelManifestNormalizationContext, ModelRef };

export {
  resolveSubagentSpawnModelSelection,
  resolveConfiguredSubagentSpawnModelSelection,
  NO_MODEL_CONFIGURED_MESSAGE,
  formatNoModelConfiguredMessage,
  requireDefaultModelForAgent,
  resolveDefaultModelForAgent,
  resolveSubagentConfiguredModelSelection,
};

export {
  normalizeStoredOverrideModel,
  resolvePersistedOverrideModelRef,
} from "./model-selection-persisted.js";

export {
  findNormalizedProviderKey,
  legacyModelKey,
  modelKey,
  normalizeProviderId,
  normalizeProviderIdForAuth,
} from "./model-ref-shared.js";
export { normalizeModelRef } from "./model-selection-normalize.js";
export { findNormalizedProviderValue, parseModelRef } from "./model-selection-normalize.js";
export {
  buildConfiguredModelCatalog,
  buildModelAliasIndex,
  inferUniqueProviderFromConfiguredModels,
  normalizeModelSelection,
  resolveBareModelDefaultProvider,
  resolveConfiguredModelRef,
  resolveConfiguredRouteModelLabel,
  resolveHooksGmailModel,
  resolveModelRefFromString,
} from "./model-selection-shared.js";
export {
  isAgentHarnessProvider,
  isCliProvider,
  prepareCliProviderClassifier,
  type CliProviderClassifier,
} from "./model-selection-cli.js";
export { getModelRefStatus } from "./model-selection-resolve.js";

export function resolvePersistedSelectedModelRef(
  params: {
    defaultProvider?: unknown;
    runtimeProvider?: unknown;
    runtimeModel?: unknown;
    overrideProvider?: unknown;
    overrideModel?: unknown;
    overrideRouteResolution?: ModelFallbackRouteResolution;
    allowManifestNormalization?: boolean;
    allowPluginNormalization?: boolean;
  } & ModelManifestNormalizationContext,
): ModelRef | null {
  const override = resolvePersistedOverrideModelRef({
    ...params,
    routeResolution: params.overrideRouteResolution,
  });
  if (override) {
    return override;
  }
  const defaultProvider = normalizeOptionalString(params.defaultProvider) ?? DEFAULT_PROVIDER;
  const runtimeProvider = normalizeOptionalString(params.runtimeProvider);
  const runtimeModel = normalizeOptionalString(params.runtimeModel);
  if (runtimeModel) {
    if (runtimeProvider) {
      return isTranscriptArtifactProvider(runtimeProvider)
        ? null
        : { provider: runtimeProvider, model: runtimeModel };
    }
    const ref = parseModelRef(runtimeModel, defaultProvider, params) ?? {
      provider: defaultProvider,
      model: runtimeModel,
    };
    return isTranscriptArtifactProvider(ref.provider) ? null : ref;
  }
  return null;
}

export async function canonicalizeCaseOnlyCatalogModelRef(params: {
  raw: string | undefined;
  cfg?: OpenClawConfig;
  defaultProvider: string;
  loadCatalog: () => Promise<ModelCatalogEntry[]>;
  preserveAuthProfile?: boolean;
}): Promise<string | undefined> {
  const rawModel = normalizeOptionalString(params.raw);
  if (!rawModel) {
    return undefined;
  }
  const split = splitTrailingAuthProfile(rawModel);
  if (split.profile && params.preserveAuthProfile === false) {
    return rawModel;
  }
  const slash = split.model.indexOf("/");
  if (slash <= 0 || slash === split.model.length - 1 || split.model === split.model.toLowerCase()) {
    return rawModel;
  }
  const resolved = resolveModelRefFromString({
    cfg: params.cfg,
    raw: split.model,
    defaultProvider: params.defaultProvider,
  });
  if (!resolved) {
    return rawModel;
  }
  const entry = findModelInCatalog(
    await params.loadCatalog(),
    resolved.ref.provider,
    resolved.ref.model,
  );
  return entry ? appendAuthProfileSuffix(`${entry.provider}/${entry.id}`, split.profile) : rawModel;
}

export function resolveReasoningDefault(params: {
  provider: string;
  model: string;
  catalog?: ModelCatalogEntry[];
}): "on" | "off" {
  const key = modelKey(params.provider, params.model);
  const candidate = params.catalog?.find(
    (entry) =>
      (entry.provider === params.provider && entry.id === params.model) ||
      (entry.provider === key && entry.id === params.model),
  );
  return candidate?.reasoning === true ? "on" : "off";
}
