import Anthropic from "@anthropic-ai/sdk";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import {
  stream,
  adjustMaxTokensForThinking,
  type Model,
  type SimpleStreamOptions,
} from "openclaw/plugin-sdk/llm";
import {
  requiresClaudeDefaultSampling,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  supportsClaudeAdaptiveThinking,
} from "openclaw/plugin-sdk/provider-model-shared";
import { resolveAnthropicThinkingEffort } from "openclaw/plugin-sdk/provider-stream-shared";
import { copyProviderAcceptanceObserver } from "openclaw/plugin-sdk/provider-transport-runtime";
import { MANTLE_CLAUDE_DEFAULT_THINKING_LEVEL } from "./model-profiles/claude-effort.generated.js";

const MANTLE_ANTHROPIC_BETA = "fine-grained-tool-streaming-2025-05-14";

function isClaudeMythosPreviewModel(model: Model): boolean {
  return [model.id, model.name, model.params?.canonicalModelId]
    .filter((value): value is string => typeof value === "string")
    .some((value) =>
      /(?:^|-)claude-mythos-preview(?=$|[^a-z0-9])/.test(
        value
          .trim()
          .toLowerCase()
          .replace(/[\s_.:]+/g, "-"),
      ),
    );
}

function resolveMantleReasoning(
  model: Model,
  requested: SimpleStreamOptions["reasoning"],
): SimpleStreamOptions["reasoning"] {
  const opus5 = resolveClaudeOpus5ModelIdentity(model) !== undefined;
  const sonnet5 = resolveClaudeSonnet5ModelIdentity(model) !== undefined;
  const mythosPreview = isClaudeMythosPreviewModel(model);
  const mandatoryMythos = resolveClaudeMythos5ModelIdentity(model) !== undefined || mythosPreview;
  const reasoning =
    requested ??
    (mandatoryMythos || opus5 || sonnet5 ? MANTLE_CLAUDE_DEFAULT_THINKING_LEVEL : undefined);
  if (opus5) {
    return reasoning === "minimal" ? "low" : reasoning;
  }
  if (sonnet5) {
    return reasoning === "off" || reasoning === "minimal" ? "low" : reasoning;
  }
  if (!mandatoryMythos) {
    return reasoning;
  }
  if (reasoning === "off" || reasoning === "minimal") {
    return "low";
  }
  return mythosPreview && (reasoning === "xhigh" || reasoning === "max") ? "high" : reasoning;
}

export function resolveMantleReply(model: Model, options?: SimpleStreamOptions) {
  const opus55 =
    resolveClaudeOpus55ModelIdentity(model) !== undefined && supportsClaudeAdaptiveThinking(model);
  if (opus55 || resolveClaudeOpusSonnet56ModelIdentity(model)) {
    const maxTokens = options?.maxTokens || model.maxTokens;
    let reasoning = options?.reasoning;
    if (opus55 && (reasoning === undefined || reasoning === "off")) {
      if (reasoning === "off" && !requiresClaudeMandatoryAdaptiveThinking(model)) {
        return { maxTokens, thinkingEnabled: false };
      }
      const defaultLevel = resolveClaudeThinkingProfile(model.id, model.params).defaultLevel;
      if (
        defaultLevel === "adaptive" ||
        defaultLevel === "ultra" ||
        defaultLevel === "persistent"
      ) {
        reasoning = undefined;
      } else {
        reasoning = defaultLevel ?? undefined;
      }
    }
    return {
      maxTokens,
      thinkingEnabled: true,
      effort: resolveAnthropicThinkingEffort({ ...model, api: "anthropic-messages" }, reasoning),
    };
  }
  const reasoning = resolveMantleReasoning(model, options?.reasoning);
  const opus5 = resolveClaudeOpus5ModelIdentity(model) !== undefined;
  const sonnet5 = resolveClaudeSonnet5ModelIdentity(model) !== undefined;
  const mythos5 = resolveClaudeMythos5ModelIdentity(model) !== undefined;
  const nativeEffort = opus5 || sonnet5 || mythos5;
  const maxTokens =
    options?.maxTokens || (nativeEffort ? model.maxTokens : Math.min(model.maxTokens, 32_000));
  if (!reasoning || reasoning === "off") {
    if (requiresClaudeMandatoryAdaptiveThinking(model) && supportsClaudeAdaptiveThinking(model)) {
      return {
        maxTokens,
        thinkingEnabled: true,
        effort: resolveAnthropicThinkingEffort({ ...model, api: "anthropic-messages" }, undefined),
      };
    }
    return { maxTokens, thinkingEnabled: false };
  }
  if (nativeEffort) {
    const effort =
      opus5 || sonnet5
        ? reasoning === "minimal" || reasoning === "low"
          ? "low"
          : reasoning === "medium" || reasoning === "xhigh" || reasoning === "max"
            ? reasoning
            : "high"
        : reasoning;
    return { maxTokens, thinkingEnabled: true, effort } as const;
  }
  if (supportsClaudeAdaptiveThinking(model)) {
    return {
      maxTokens,
      thinkingEnabled: true,
      // SAFETY: Mantle only registers this stream for Anthropic Messages.
      effort: resolveAnthropicThinkingEffort(model as Model<"anthropic-messages">, reasoning),
    };
  }
  const thinkingBudgets = {
    max: 16384,
    xhigh: 16384,
    ...options?.thinkingBudgets,
  };
  const adjusted = adjustMaxTokensForThinking(maxTokens || 0, model.maxTokens, reasoning, {
    ...thinkingBudgets,
    ...(reasoning === "xhigh" ? { high: thinkingBudgets.xhigh } : {}),
  });
  const thinkingEnabled = adjusted.thinkingBudget >= 1024;
  return {
    maxTokens: adjusted.maxTokens,
    thinkingEnabled,
    ...(thinkingEnabled ? { thinkingBudgetTokens: adjusted.thinkingBudget } : {}),
  };
}

export function createMantleAnthropicStreamFn(): StreamFn {
  return (model, context, options) => {
    const messagesModel = model as Model<"anthropic-messages">;
    const apiKey = options?.apiKey ?? "";
    const trimmed = model.baseUrl.replace(/\/+$/, "");
    const baseURL = trimmed.endsWith("/anthropic")
      ? trimmed
      : trimmed.endsWith("/v1")
        ? `${trimmed.slice(0, -"/v1".length)}/anthropic`
        : `${trimmed}/anthropic`;
    const createClient = ({
      fetch,
      maxRetries,
    }: {
      fetch: typeof globalThis.fetch | undefined;
      maxRetries: number;
    }) =>
      new Anthropic({
        apiKey: null,
        authToken: apiKey,
        baseURL,
        dangerouslyAllowBrowser: true,
        defaultHeaders: {
          accept: "application/json",
          "anthropic-dangerous-direct-browser-access": "true",
          "anthropic-beta": MANTLE_ANTHROPIC_BETA,
          ...model.headers,
          ...options?.headers,
        },
        fetch,
        maxRetries,
      });
    const base = copyProviderAcceptanceObserver(options, {
      ...(requiresClaudeDefaultSampling(model) ? {} : { temperature: options?.temperature }),
      ...resolveMantleReply(model, options),
      signal: options?.signal,
      apiKey,
      cacheRetention: options?.cacheRetention,
      sessionId: options?.sessionId,
      onPayload: options?.onPayload,
      onResponse: options?.onResponse,
      maxRetryDelayMs: options?.maxRetryDelayMs,
      metadata: options?.metadata,
    });
    return stream(messagesModel, context, { ...base, createClient });
  };
}
