import {
  isOpenAIResponsesApi,
  resolveOpenAIResponsesPromptCacheLifetimeMs,
} from "@openclaw/ai/transports";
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
    // Config-only OpenAI-compatible providers have no hook; require an explicit opt-in.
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

/**
 * Last cache touch of this session on the route: the transcript marker, moved forward by the
 * session's recorded prewarm (`SessionEntry.promptCacheKeepWarm`) when the reply it warmed is
 * in this transcript and the route matches. No marker means no clock, as before.
 */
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

/**
 * The cache-write tier the session's latest responses on this route proved: the newest write
 * wins (both tiers in one response: the shorter); a pure read keeps the earlier tier. The walk
 * stops at a compaction, reset or model change, which start another prefix.
 */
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
  branch: readonly TranscriptEntry[];
  retention: "none" | "short" | "long" | undefined;
  promptCacheTtl: unknown;
}): number | undefined {
  const { api } = params.model;
  if (api === "anthropic-messages") {
    return readObservedPromptCacheTtlMs(params.branch, params.route);
  }
  if (!isOpenAIResponsesApi(api) || api === "openai-chatgpt-responses") {
    return undefined;
  }
  return resolveOpenAIResponsesPromptCacheLifetimeMs(
    params.model,
    params.retention ?? "short",
    params.promptCacheTtl === "12h" || params.promptCacheTtl === "30m"
      ? params.promptCacheTtl
      : undefined,
  );
}
