import { resolveRemovedGoogleAdaptiveThinkingLevel } from "@openclaw/ai/internal/google-model-family";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import { parseModelRef } from "../../../agents/model-selection-normalize.js";
import { normalizeThinkLevel } from "../../../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveStoredModelOverrideCore } from "../../../sessions/stored-model-overrides.js";
import {
  createGoogleAdaptiveRouteResolver,
  type GoogleAdaptiveRouteResolver,
} from "./google-adaptive-route.js";

export type GoogleAdaptiveSessionDefaultModel =
  | string
  | {
      provider?: string;
      model?: string;
    };

function normalizeDefaultModel(defaultModelRef?: GoogleAdaptiveSessionDefaultModel): {
  provider?: string;
  model?: string;
  profile?: string;
} {
  if (!defaultModelRef) {
    return {};
  }
  if (typeof defaultModelRef === "string") {
    const trimmed = defaultModelRef.trim();
    if (!trimmed) {
      return {};
    }
    const { model: stripped, profile } = splitTrailingAuthProfile(trimmed);
    const parsed = parseModelRef(stripped, "");
    return parsed
      ? { provider: normalizeProviderId(parsed.provider), model: parsed.model, profile }
      : { model: stripped, profile };
  }
  const modelParts = defaultModelRef.model
    ? splitTrailingAuthProfile(defaultModelRef.model.trim())
    : undefined;
  return {
    provider: defaultModelRef.provider ? normalizeProviderId(defaultModelRef.provider) : undefined,
    model: modelParts?.model,
    profile: modelParts?.profile,
  };
}

function resolveSelectedSessionModel(params: {
  entry: SessionEntry;
  sessionKey?: string;
  defaultModelRef?: GoogleAdaptiveSessionDefaultModel;
  loadSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
}): { provider?: string; model?: string; profile?: string } {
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
    const { model, profile } = splitTrailingAuthProfile(selectedOverride.model.trim());
    return {
      provider: provider ? normalizeProviderId(provider) : undefined,
      model,
      profile,
    };
  }
  return fallback;
}

export function repairGoogleAdaptiveSessionEntry(
  entry: SessionEntry,
  options?: {
    sessionKey?: string;
    agentId?: string;
    defaultModelRef?: GoogleAdaptiveSessionDefaultModel;
    cfg?: OpenClawConfig;
    env?: NodeJS.ProcessEnv;
    resolveRoute?: GoogleAdaptiveRouteResolver;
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
  const resolveRoute =
    options?.resolveRoute ??
    createGoogleAdaptiveRouteResolver({
      cfg: options?.cfg,
      env: options?.env,
    });
  const pinnedProfileId = entry.authProfileOverride?.trim() || selected.profile;
  const route = resolveRoute({
    provider: selected.provider,
    modelId: selected.model,
    agentId: options?.agentId,
    pinnedProfileId,
  });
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
