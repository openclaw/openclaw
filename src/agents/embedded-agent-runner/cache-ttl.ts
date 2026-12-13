import { resolvePromptCachePrewarmRefusal } from "@openclaw/ai/internal/shared";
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

type PromptCacheLifetimeParams = {
  model: Model;
  route: { provider: string; model: string };
  readBranch: () => readonly TranscriptEntry[];
  retention: "none" | "short" | "long" | undefined;
  promptCacheTtl: unknown;
};

/**
 * The route's prompt-cache lifetime. With `renewal`, the lifetime a prewarm of this request
 * renews, or why it renews none: a lifetime shown for the session does not mean its transport
 * can renew it.
 */
export function resolvePromptCacheLifetimeMs(params: PromptCacheLifetimeParams): number | undefined;
export function resolvePromptCacheLifetimeMs(
  params: PromptCacheLifetimeParams & { renewal: { requestParams?: Record<string, unknown> } },
): number | string;
export function resolvePromptCacheLifetimeMs(
  params: PromptCacheLifetimeParams & { renewal?: { requestParams?: Record<string, unknown> } },
): number | string | undefined {
  const refusal =
    params.renewal &&
    (params.retention === "none"
      ? "no known warmable lifetime"
      : resolvePromptCachePrewarmRefusal(params.model, params.renewal.requestParams));
  if (refusal) {
    return refusal;
  }
  const ttlMs =
    resolveOpenAIResponsesPromptCacheLifetimeMs(
      params.model,
      params.retention ?? "short",
      params.promptCacheTtl === "12h" || params.promptCacheTtl === "30m"
        ? params.promptCacheTtl
        : undefined,
    ) ?? readObservedPromptCacheTtlMs(params.readBranch(), params.route);
  return ttlMs ?? (params.renewal ? "no known warmable lifetime" : undefined);
}
