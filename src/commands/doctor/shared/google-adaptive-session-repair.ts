import { resolveRemovedGoogleAdaptiveThinkingLevel } from "@openclaw/ai/internal/google-model-family";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import { parseModelRef } from "../../../agents/model-selection-normalize.js";
import { normalizeThinkLevel } from "../../../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../../../config/sessions/types.js";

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

function resolveEffectiveSessionModel(
  entry: SessionEntry,
  defaultModelRef?: GoogleAdaptiveSessionDefaultModel,
): { provider?: string; model?: string } {
  const fallback = normalizeDefaultModel(defaultModelRef);
  if (typeof entry.modelOverride === "string" && entry.modelOverride.trim()) {
    const { model: stripped } = splitTrailingAuthProfile(entry.modelOverride.trim());
    const parsed = parseModelRef(stripped, "");
    if (parsed) {
      return {
        provider: normalizeProviderId(entry.providerOverride ?? parsed.provider),
        model: parsed.model,
      };
    }
    const provider = entry.providerOverride ?? fallback.provider;
    return {
      provider: provider ? normalizeProviderId(provider) : undefined,
      model: stripped,
    };
  }
  if (typeof entry.model === "string" && entry.model.trim()) {
    const { model: stripped } = splitTrailingAuthProfile(entry.model.trim());
    const parsed = parseModelRef(stripped, "");
    if (parsed) {
      return {
        provider: normalizeProviderId(entry.modelProvider ?? parsed.provider),
        model: parsed.model,
      };
    }
    const provider = entry.modelProvider ?? fallback.provider;
    return {
      provider: provider ? normalizeProviderId(provider) : undefined,
      model: stripped,
    };
  }
  return fallback;
}

export function repairGoogleAdaptiveSessionEntry(
  entry: SessionEntry,
  defaultModelRef?: GoogleAdaptiveSessionDefaultModel,
): boolean {
  if (normalizeThinkLevel(entry.thinkingLevel) !== "adaptive") {
    return false;
  }
  const effective = resolveEffectiveSessionModel(entry, defaultModelRef);
  if (!effective.provider || !effective.model) {
    return false;
  }
  const replacement = resolveRemovedGoogleAdaptiveThinkingLevel({
    provider: effective.provider,
    modelId: effective.model,
  });
  if (!replacement) {
    return false;
  }
  entry.thinkingLevel = replacement;
  return true;
}
