import {
  usesClaude5RequestContract,
  type Model,
  type SimpleStreamOptions,
} from "@openclaw/llm-core";
import type { AnthropicOptions } from "../provider-options.js";
import {
  defaultsClaudeAdaptiveThinking,
  requiresClaudeAdaptiveThinking,
  resolveAnthropicThinkingEffort,
  supportsClaudeAdaptiveThinking,
} from "../providers/anthropic-model-contract.js";
import { resolveCacheRetention } from "../providers/cache-retention.js";
import { adjustMaxTokensForThinking } from "../providers/simple-options.js";
import { resolveAnthropicCacheOptions } from "./anthropic-payload-policy.js";
import { resolveProviderEndpoint } from "./host-policy.js";
import { copyProviderAcceptanceObserver } from "./transport-stream-shared.js";

const ANTHROPIC_MESSAGES_DEFAULT_MAX_TOKENS = 4_096;
const ANTHROPIC_MESSAGES_FALLBACK_CONTEXT_DIVISOR = 4;

export type AnthropicTransportOptions = AnthropicOptions &
  Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets" | "stop"> & {
    authProfileId?: string;
  };

function resolvePositiveAnthropicTokenLimit(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const floored = Math.floor(value);
  return floored > 0 ? floored : undefined;
}

export function resolveAnthropicMessagesMaxTokens(params: {
  modelContextWindow: number | undefined;
  modelMaxTokens: number | undefined;
  requestedMaxTokens: number | undefined;
  useModelDefault?: boolean;
}): number | undefined {
  const requested = resolvePositiveAnthropicTokenLimit(params.requestedMaxTokens);
  if (requested !== undefined) {
    return requested;
  }
  const modelMax = resolvePositiveAnthropicTokenLimit(params.modelMaxTokens);
  if (modelMax !== undefined) {
    return params.useModelDefault ? modelMax : Math.min(modelMax, 32_000);
  }
  if (params.modelMaxTokens !== undefined) {
    return undefined;
  }
  const contextWindow = resolvePositiveAnthropicTokenLimit(params.modelContextWindow);
  return contextWindow === undefined
    ? ANTHROPIC_MESSAGES_DEFAULT_MAX_TOKENS
    : Math.max(
        1,
        Math.min(
          ANTHROPIC_MESSAGES_DEFAULT_MAX_TOKENS,
          Math.floor(contextWindow / ANTHROPIC_MESSAGES_FALLBACK_CONTEXT_DIVISOR),
        ),
      );
}

function nativeCacheEndpoint(baseUrl: string | undefined) {
  const url = baseUrl && URL.parse(baseUrl);
  return url &&
    url.protocol === "https:" &&
    !url.port &&
    url.href === url.origin + url.pathname &&
    /^\/(?:v1\/?)?$/.test(url.pathname)
    ? url
    : undefined;
}

function supportsProfileCacheRetention(
  model: Model,
  client: AnthropicOptions["client"],
  profile: "provider" | "transport",
): boolean {
  const managed = profile === "transport";
  if (
    model.api !== "anthropic-messages" &&
    !(managed && model.api === "openclaw-anthropic-messages-transport")
  ) {
    return false;
  }
  const endpoint = nativeCacheEndpoint(
    model.provider === "anthropic"
      ? model.baseUrl || process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com"
      : model.baseUrl,
  );
  if (!endpoint) {
    return false;
  }
  const { endpointClass } = resolveProviderEndpoint(model);
  if (model.provider === "anthropic") {
    return (
      (endpointClass === "anthropic-public" || endpointClass === "default") &&
      endpoint.hostname === "api.anthropic.com" &&
      (managed || endpoint.pathname === "/") &&
      (!client || nativeCacheEndpoint(client.baseURL)?.href === endpoint.href)
    );
  }
  if (
    model.provider !== "anthropic-vertex" ||
    (endpointClass !== "google-vertex" && endpointClass !== "default") ||
    managed ||
    !client ||
    !("region" in client) ||
    typeof client.region !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,50}[a-z0-9])?$/.test(client.region)
  ) {
    return false;
  }
  const { region } = client;
  const host =
    region === "global"
      ? "aiplatform.googleapis.com"
      : region === "us" || region === "eu"
        ? `aiplatform.${region}.rep.googleapis.com`
        : `${region}-aiplatform.googleapis.com`;
  const target = nativeCacheEndpoint(client.baseURL);
  return endpoint.hostname === host && target?.hostname === host && target.pathname !== "/";
}

export function resolveAnthropicRequestCache(
  model: Model<"anthropic-messages">,
  options: AnthropicOptions | undefined,
  profile: "provider" | "transport",
) {
  const fallback = options?.cacheRetentionDefault;
  const retention =
    options?.cacheRetention === undefined &&
    fallback !== undefined &&
    supportsProfileCacheRetention(model, options?.client, profile)
      ? resolveCacheRetention(undefined, fallback)
      : options?.cacheRetention;
  return resolveAnthropicCacheOptions(model, retention);
}

export function resolveAnthropicTransportOptions(
  model: Model<"anthropic-messages">,
  options: AnthropicTransportOptions | undefined,
  apiKey: string,
): AnthropicTransportOptions {
  const baseMaxTokens = resolveAnthropicMessagesMaxTokens({
    modelContextWindow: model.contextWindow,
    modelMaxTokens: model.maxTokens,
    requestedMaxTokens: options?.maxTokens,
    useModelDefault: usesClaude5RequestContract(model),
  });
  if (baseMaxTokens === undefined) {
    throw new Error(
      `Anthropic Messages transport requires a positive maxTokens value for ${model.provider}/${model.id}`,
    );
  }
  const resolved = copyProviderAcceptanceObserver(options, {
    temperature: options?.temperature,
    stop: options?.stop,
    maxTokens: baseMaxTokens,
    signal: options?.signal,
    apiKey,
    cacheRetention: options?.cacheRetention,
    ...(options?.cacheRetentionDefault !== undefined
      ? { cacheRetentionDefault: options.cacheRetentionDefault }
      : {}),
    ...(options?.cachePrewarm ? { cachePrewarm: true as const } : {}),
    sessionId: options?.sessionId,
    headers: options?.headers,
    onPayload: options?.onPayload,
    onResponse: options?.onResponse,
    metadata: options?.metadata,
    interleavedThinking: options?.interleavedThinking,
    toolChoice: options?.toolChoice,
    thinkingBudgets: options?.thinkingBudgets,
    thinkingDisplay: options?.thinkingDisplay,
    reasoning: options?.reasoning,
    cacheTtlPruning: options?.cacheTtlPruning,
    onClaudeCodeVersionRequired: options?.onClaudeCodeVersionRequired,
    onFastModeUnsupported: options?.onFastModeUnsupported,
    ...(options?.authProfileId ? { authProfileId: options.authProfileId } : {}),
  } satisfies AnthropicTransportOptions);
  resolved.reasoning = applyAnthropicThinkingOptions(model, resolved, options, "transport");
  return resolved;
}

export function applyAnthropicThinkingOptions(
  model: Model<"anthropic-messages">,
  resolved: Pick<AnthropicOptions, "thinkingEnabled" | "thinkingBudgetTokens" | "effort"> & {
    maxTokens: number;
  },
  options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined,
  profile: "provider" | "transport",
): SimpleStreamOptions["reasoning"] {
  const managed = profile === "transport";
  const reasoning =
    options?.reasoning === "off" && requiresClaudeAdaptiveThinking(model)
      ? "low"
      : options?.reasoning;
  if (reasoning === "off") {
    resolved.thinkingEnabled = false;
    return reasoning;
  }
  if (!reasoning || supportsClaudeAdaptiveThinking(model)) {
    resolved.thinkingEnabled = Boolean(reasoning) || defaultsClaudeAdaptiveThinking(model);
    if (resolved.thinkingEnabled) {
      resolved.effort = resolveAnthropicThinkingEffort(model, reasoning);
    }
    return reasoning;
  }
  const adjusted = adjustMaxTokensForThinking(
    resolved.maxTokens,
    (managed ? resolvePositiveAnthropicTokenLimit(model.maxTokens) : model.maxTokens) ??
      resolved.maxTokens,
    managed && reasoning === "max" ? "high" : reasoning,
    options?.thinkingBudgets,
  );
  const thinkingEnabled = adjusted.thinkingBudget >= 1024;
  if (managed || thinkingEnabled) {
    resolved.maxTokens = adjusted.maxTokens;
  }
  resolved.thinkingEnabled = thinkingEnabled;
  resolved.thinkingBudgetTokens = thinkingEnabled ? adjusted.thinkingBudget : undefined;
  return reasoning;
}

export function resolveCompletionTokenReservation(
  model: Model,
  maxTokens: number,
  reasoning: SimpleStreamOptions["reasoning"],
): number {
  if (
    !reasoning ||
    reasoning === "off" ||
    (model.api !== "anthropic-messages" && model.api !== "bedrock-converse-stream")
  ) {
    return maxTokens;
  }
  return adjustMaxTokensForThinking(
    maxTokens,
    resolvePositiveAnthropicTokenLimit(model.maxTokens) ?? Number.POSITIVE_INFINITY,
    reasoning,
  ).maxTokens;
}
