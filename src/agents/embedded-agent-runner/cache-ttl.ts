import { resolveOpenAIResponsesPromptCacheLifetimeMs } from "@openclaw/ai/transports";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isAnthropicFamilyCacheTtlEligible } from "../../llm/providers/stream-wrappers/anthropic-family-cache-semantics.js";
import type { Model } from "../../llm/types.js";
import { resolveProviderCacheTtlEligibility } from "../../plugins/provider-runtime.js";
import type { ProviderCacheTtlEligibilityContext } from "../../plugins/provider-transport.types.js";
import type { SessionManagerCore } from "../sessions/session-manager-core.js";
import {
  type CacheTtlContext,
  sessionManagerReadCacheTtlTimestamp,
} from "../sessions/session-manager-view-types.js";
import type { SessionEntry as TranscriptEntry } from "../sessions/session-manager.js";
import { isGooglePromptCacheEligible } from "./prompt-cache-retention.js";

export function isCacheTtlEligibleProvider(
  provider: string,
  modelId: string,
  modelApi?: string,
  route?: Pick<ProviderCacheTtlEligibilityContext, "baseUrl" | "supportsPromptCacheKey">,
): boolean {
  const normalizedProvider = normalizeLowercaseStringOrEmpty(provider);
  const normalizedModelId = normalizeLowercaseStringOrEmpty(modelId);
  const pluginEligibility = resolveProviderCacheTtlEligibility({
    provider: normalizedProvider,
    context: {
      provider: normalizedProvider,
      modelId: normalizedModelId,
      modelApi,
      baseUrl: route?.baseUrl,
      supportsPromptCacheKey: route?.supportsPromptCacheKey,
    },
  });
  if (pluginEligibility !== undefined) {
    return pluginEligibility;
  }
  return (
    (route?.supportsPromptCacheKey === true &&
      (modelApi === "openai-responses" ||
        modelApi === "openai-completions" ||
        modelApi === "openai-chatgpt-responses")) ||
    isAnthropicFamilyCacheTtlEligible({
      provider: normalizedProvider,
      modelId: normalizedModelId,
      modelApi,
    }) ||
    (normalizedProvider === "kilocode" && normalizedModelId.startsWith("anthropic/")) ||
    isGooglePromptCacheEligible({ modelApi, modelId: normalizedModelId })
  );
}

export function readLastCacheTtlTimestamp(
  sessionManager: Pick<SessionManagerCore, typeof sessionManagerReadCacheTtlTimestamp>,
  context?: CacheTtlContext,
  keepWarm?: SessionEntry["promptCacheKeepWarm"],
): number | null {
  try {
    return sessionManager[sessionManagerReadCacheTtlTimestamp](context, keepWarm);
  } catch {
    return null;
  }
}

export function readObservedPromptCacheTtlMs(
  entries: readonly TranscriptEntry[],
  route: { provider: string; model: string },
): number | undefined {
  for (const entry of entries.toReversed()) {
    if (entry.type === "compaction" || entry.type === "reset" || entry.type === "model_change") {
      return undefined;
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    const message = entry.message;
    if (message.provider !== route.provider || message.model !== route.model) {
      return undefined;
    }
    if ((message.usage?.cacheWrite5m ?? 0) > 0) {
      return 5 * 60_000;
    }
    if ((message.usage?.cacheWrite1h ?? 0) > 0) {
      return 60 * 60_000;
    }
  }
  return undefined;
}

export function resolvePromptCacheLifetimeMs(params: {
  model: Model;
  route: { provider: string; model: string };
  readBranch: () => readonly TranscriptEntry[];
  retention: "none" | "short" | "long" | undefined;
  promptCacheTtl: unknown;
}): number | undefined {
  return (
    resolveOpenAIResponsesPromptCacheLifetimeMs(
      params.model,
      params.retention ?? "short",
      params.promptCacheTtl === "12h" || params.promptCacheTtl === "30m"
        ? params.promptCacheTtl
        : undefined,
    ) ?? readObservedPromptCacheTtlMs(params.readBranch(), params.route)
  );
}
