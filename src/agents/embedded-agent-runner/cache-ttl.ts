import { resolveOpenAIResponsesPromptCacheLifetimeMs } from "@openclaw/ai/transports";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isAnthropicFamilyCacheTtlEligible } from "../../llm/providers/stream-wrappers/anthropic-family-cache-semantics.js";
import type { Model } from "../../llm/types.js";
import {
  resolveProviderCacheTtlEligibility,
  resolveProviderPromptCacheLifetimeMs,
} from "../../plugins/provider-runtime.js";
import type { ProviderCacheTtlEligibilityContext } from "../../plugins/provider-transport.types.js";
import type { AgentMessage } from "../runtime/index.js";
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
    const observed = observeReplyCacheTtl(entry.message, route);
    if (observed !== "unwritten") {
      return observed;
    }
  }
  return undefined;
}

/** A reply's written cache tier; 5m wins over 1h, another route ends the search. */
function observeReplyCacheTtl(
  message: {
    provider?: string;
    model?: string;
    usage?: { cacheWrite5m?: number; cacheWrite1h?: number };
  },
  route: { provider: string; model: string },
): number | undefined | "unwritten" {
  if (message.provider !== route.provider || message.model !== route.model) {
    return undefined;
  }
  if ((message.usage?.cacheWrite5m ?? 0) > 0) {
    return 5 * 60_000;
  }
  if ((message.usage?.cacheWrite1h ?? 0) > 0) {
    return 60 * 60_000;
  }
  return "unwritten";
}

/** The lifetime the route's configuration sets (OpenAI Responses), before observed tiers. */
function resolveConfiguredPromptCacheLifetimeMs(params: {
  model: Model;
  retention: "none" | "short" | "long" | undefined;
  promptCacheTtl: unknown;
}): number | undefined {
  return resolveOpenAIResponsesPromptCacheLifetimeMs(
    params.model,
    params.retention ?? "short",
    params.promptCacheTtl === "12h" || params.promptCacheTtl === "30m"
      ? params.promptCacheTtl
      : undefined,
  );
}

/** The lifetime the route's provider plugin declares for an implicit cache, after observed tiers. */
function resolveDeclaredPromptCacheLifetimeMs(
  model: Model,
  retention: "short" | "long" | undefined,
): number | undefined {
  return resolveProviderPromptCacheLifetimeMs({
    provider: model.provider,
    context: {
      provider: model.provider,
      modelId: model.id,
      modelApi: model.api,
      baseUrl: model.baseUrl,
      ...(retention ? { cacheRetention: retention } : {}),
    },
  });
}

/**
 * The route's prompt-cache lifetime as of replay history ending at its own reply: none when
 * caching is off, else the configured OpenAI lifetime, else the tier its latest replies wrote.
 */
export function resolveReplayCacheLifetimeMs(params: {
  model: Model;
  route: { provider: string; model: string };
  history: readonly AgentMessage[];
  retention: "none" | "short" | "long" | undefined;
  promptCacheTtl: unknown;
}): number | undefined {
  if (params.retention === "none") {
    return undefined;
  }
  const configured = resolveConfiguredPromptCacheLifetimeMs(params);
  if (configured !== undefined) {
    return configured;
  }
  // An implicit cache holds what the route's own replies sent, so a declared lifetime needs one.
  let served = false;
  for (const message of params.history.toReversed()) {
    if (message.role === "compactionSummary") {
      break;
    }
    if (message.role !== "assistant") {
      continue;
    }
    const observed = observeReplyCacheTtl(message, params.route);
    if (observed !== "unwritten") {
      return (
        observed ??
        (served ? resolveDeclaredPromptCacheLifetimeMs(params.model, params.retention) : undefined)
      );
    }
    served = true;
  }
  return served ? resolveDeclaredPromptCacheLifetimeMs(params.model, params.retention) : undefined;
}

/**
 * The idle lifetime of the route's prompt cache, for keep-warm and the cache countdown: the
 * documented OpenAI Responses lifetime, else the write tier the session's own responses reported,
 * else the lifetime the route's provider plugin declares.
 */
export function resolvePromptCacheLifetimeMs(params: {
  model: Model;
  route: { provider: string; model: string };
  readBranch: () => readonly TranscriptEntry[];
  retention: "none" | "short" | "long" | undefined;
  promptCacheTtl: unknown;
}): number | undefined {
  if (params.retention === "none") {
    return undefined;
  }
  return (
    resolveConfiguredPromptCacheLifetimeMs(params) ??
    readObservedPromptCacheTtlMs(params.readBranch(), params.route) ??
    resolveDeclaredPromptCacheLifetimeMs(params.model, params.retention)
  );
}

export function usesAnthropicOneHourCacheWriteSurcharge(params: {
  provider: string;
  modelId: string;
  modelApi?: string;
  retention?: "none" | "short" | "long";
  cacheControlFormat?: string;
  supportsLongCacheRetention?: boolean;
}): boolean {
  if (params.retention !== "long") {
    return false;
  }
  if (
    isAnthropicFamilyCacheTtlEligible({
      provider: params.provider,
      modelId: params.modelId,
      modelApi: params.modelApi,
    })
  ) {
    return params.supportsLongCacheRetention !== false;
  }
  return params.cacheControlFormat === "anthropic" && params.supportsLongCacheRetention === true;
}
