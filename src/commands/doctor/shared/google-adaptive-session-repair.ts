import { resolveRemovedGoogleAdaptiveThinkingLevel } from "@openclaw/ai/internal/google-model-family";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import { parseModelRef } from "../../../agents/model-selection-normalize.js";
import { normalizeThinkLevel } from "../../../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveStoredModelOverrideCore } from "../../../sessions/stored-model-overrides.js";

export type GoogleAdaptiveSessionDefaultModel =
  | string
  | {
      provider?: string;
      model?: string;
    };

function normalizeDefaultModel(defaultModelRef?: GoogleAdaptiveSessionDefaultModel): {
  provider?: string;
  model?: string;
} {
  if (!defaultModelRef) {
    return {};
  }
  if (typeof defaultModelRef === "string") {
    const trimmed = defaultModelRef.trim();
    if (!trimmed) {
      return {};
    }
    const { model: stripped } = splitTrailingAuthProfile(trimmed);
    const parsed = parseModelRef(stripped, "");
    return parsed
      ? { provider: normalizeProviderId(parsed.provider), model: parsed.model }
      : { model: stripped };
  }
  return {
    provider: defaultModelRef.provider ? normalizeProviderId(defaultModelRef.provider) : undefined,
    model: defaultModelRef.model,
  };
}

function resolveConfiguredProviderRoute(
  cfg: OpenClawConfig | undefined,
  provider: string,
  modelId: string,
): {
  api?: string;
  baseUrl?: string;
  thinkingLevelMap?: Partial<Record<string, string | null>>;
} {
  const providerConfig = cfg?.models?.providers?.[provider];
  const models = providerConfig?.models;
  const lowerModel = modelId.toLowerCase();
  const found = Array.isArray(models)
    ? models.find((entry) => typeof entry?.id === "string" && entry.id.toLowerCase() === lowerModel)
    : undefined;
  return {
    api: found?.api ?? providerConfig?.api,
    baseUrl: found?.baseUrl ?? providerConfig?.baseUrl,
    thinkingLevelMap: found?.thinkingLevelMap,
  };
}

function resolveSelectedSessionModel(params: {
  entry: SessionEntry;
  sessionKey?: string;
  defaultModelRef?: GoogleAdaptiveSessionDefaultModel;
  loadSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
}): { provider?: string; model?: string } {
  const fallback = normalizeDefaultModel(params.defaultModelRef);
  const selectedOverride = resolveStoredModelOverrideCore({
    sessionEntry: params.entry,
    sessionKey: params.sessionKey,
    parentSessionKey: params.entry.parentSessionKey,
    defaultProvider: fallback.provider,
    loadSessionEntry: params.loadSessionEntry,
  });
  if (selectedOverride) {
    const provider = selectedOverride.provider ?? fallback.provider;
    return {
      provider: provider ? normalizeProviderId(provider) : undefined,
      model: selectedOverride.model,
    };
  }
  return fallback;
}

export function repairGoogleAdaptiveSessionEntry(
  entry: SessionEntry,
  options?: {
    sessionKey?: string;
    defaultModelRef?: GoogleAdaptiveSessionDefaultModel;
    cfg?: OpenClawConfig;
    loadSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
  },
): boolean {
  if (normalizeThinkLevel(entry.thinkingLevel) !== "adaptive") {
    return false;
  }
  const selected = resolveSelectedSessionModel({
    entry,
    sessionKey: options?.sessionKey,
    defaultModelRef: options?.defaultModelRef,
    loadSessionEntry: options?.loadSessionEntry,
  });
  if (!selected.provider || !selected.model) {
    return false;
  }
  const route = resolveConfiguredProviderRoute(options?.cfg, selected.provider, selected.model);
  const replacement = resolveRemovedGoogleAdaptiveThinkingLevel({
    provider: selected.provider,
    modelId: selected.model,
    api: route.api,
    baseUrl: route.baseUrl,
    thinkingLevelMap: route.thinkingLevelMap,
  });
  if (!replacement) {
    return false;
  }
  entry.thinkingLevel = replacement;
  return true;
}
