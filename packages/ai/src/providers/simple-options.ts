import {
  providerRequestObservation,
  providerSnapshotText,
  providerToolResultObserver,
  reasoningTagTextPolicy,
} from "../provider-options.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_DEFERRED_TOOL_NAMES,
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
  PROVIDER_STATE_SOURCE,
  type ProviderStreamOptions,
} from "../provider-types.js";
import { modelRequestBodyState } from "../transports/model-request-body.js";
import { responsesServiceTierObserver } from "../transports/openai-responses-contracts.js";
import { copyProviderAcceptanceObserver } from "../transports/transport-stream-shared.js";
import type { Model, SimpleStreamOptions, ThinkingBudgets, ThinkingLevel } from "../types.js";

type FirstEventStreamOptions = {
  firstEventTimeoutMs?: number;
  onFirstEventTimeout?: (reason: Error) => void;
};

export function buildBaseOptions(
  model: Model,
  options?: SimpleStreamOptions & ProviderStreamOptions,
  apiKey?: string,
): ProviderStreamOptions & FirstEventStreamOptions & Pick<SimpleStreamOptions, "serviceTier"> {
  void model;
  const firstEventOptions = options as FirstEventStreamOptions | undefined;
  const baseOptions = {
    [PROVIDER_CONTEXT_HANDOFF]: options?.[PROVIDER_CONTEXT_HANDOFF],
    [PROVIDER_MODEL_INPUT]: options?.[PROVIDER_MODEL_INPUT],
    [PROVIDER_DEFERRED_TOOL_NAMES]: options?.[PROVIDER_DEFERRED_TOOL_NAMES],
    [PROVIDER_STATE_SCOPE]: options?.[PROVIDER_STATE_SCOPE],
    [PROVIDER_STATE_SOURCE]: options?.[PROVIDER_STATE_SOURCE],
    temperature: options?.temperature,
    ...(options?.serviceTier ? { serviceTier: options.serviceTier } : {}),
    maxTokens: options?.maxTokens,
    responseFormat: options?.responseFormat,
    stop: options?.stop,
    signal: options?.signal,
    apiKey: apiKey || options?.apiKey,
    transport: options?.transport,
    cacheRetention: options?.cacheRetention,
    ...(options?.cacheRetentionDefault !== undefined
      ? { cacheRetentionDefault: options.cacheRetentionDefault }
      : {}),
    ...(options?.cachePrewarm ? { cachePrewarm: true as const } : {}),
    promptCacheTtl: options?.promptCacheTtl,
    sessionId: options?.sessionId,
    promptCacheKey: options?.promptCacheKey,
    headers: options?.headers,
    onPayload: options?.onPayload,
    onResponse: options?.onResponse,
    onProviderWait: options?.onProviderWait,
    timeoutMs: options?.timeoutMs,
    firstEventTimeoutMs: firstEventOptions?.firstEventTimeoutMs,
    onFirstEventTimeout: firstEventOptions?.onFirstEventTimeout,
    maxRetryDelayMs: options?.maxRetryDelayMs,
    metadata: options?.metadata,
  };
  providerToolResultObserver.copy(options, baseOptions);
  providerSnapshotText.copy(options, baseOptions);
  providerRequestObservation.attach(baseOptions, providerRequestObservation.get(options));
  reasoningTagTextPolicy.copy(options, baseOptions);
  responsesServiceTierObserver.copy(options, baseOptions);
  modelRequestBodyState(baseOptions, options);
  return copyProviderAcceptanceObserver(options, baseOptions);
}

export function resolvePositiveModelMaxTokens(maxTokens: number | undefined): number | undefined {
  return typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
    ? maxTokens
    : undefined;
}

export function clampMaxTokensToModel(model: Model, requestedMaxTokens: number): number;
export function clampMaxTokensToModel(
  model: Model,
  requestedMaxTokens: number | undefined,
): number | undefined;
export function clampMaxTokensToModel(
  model: Model,
  requestedMaxTokens: number | undefined,
): number | undefined {
  if (requestedMaxTokens === undefined) {
    return undefined;
  }
  const effectiveModelMaxTokens =
    resolvePositiveModelMaxTokens(model.maxTokens) ?? requestedMaxTokens;
  return Math.max(1, Math.min(requestedMaxTokens, effectiveModelMaxTokens));
}

export function clampReasoning(effort: ThinkingLevel): Exclude<ThinkingLevel, "xhigh">;
export function clampReasoning(
  effort: ThinkingLevel | undefined,
): Exclude<ThinkingLevel, "xhigh"> | undefined;
export function clampReasoning(
  effort: ThinkingLevel | undefined,
): Exclude<ThinkingLevel, "xhigh"> | undefined {
  return effort === "xhigh" ? "high" : effort;
}

export function adjustMaxTokensForThinking(
  baseMaxTokens: number | undefined,
  modelMaxTokens: number,
  reasoningLevel: ThinkingLevel,
  customBudgets?: ThinkingBudgets,
): { maxTokens: number; thinkingBudget: number } {
  const defaultBudgets: Required<ThinkingBudgets> = {
    minimal: 1024,
    low: 2048,
    medium: 8192,
    high: 16384,
    max: 32768,
  };
  const budgets = { ...defaultBudgets, ...customBudgets };

  const minOutputTokens = 1024;
  const level = clampReasoning(reasoningLevel);
  let thinkingBudget = budgets[level];
  const maxTokens =
    baseMaxTokens === undefined
      ? modelMaxTokens
      : Math.min(baseMaxTokens + thinkingBudget, modelMaxTokens);

  if (maxTokens <= thinkingBudget) {
    thinkingBudget = Math.max(0, maxTokens - minOutputTokens);
  }

  return { maxTokens, thinkingBudget };
}
