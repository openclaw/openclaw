import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { normalizeOpenAIReasoningEffort } from "../../../packages/ai/src/providers/openai-reasoning-effort.js";
import { resolveOpenAIRequestReasoning } from "../../../packages/ai/src/providers/openai-request-reasoning.js";
import {
  ALL_THINKING_LEVELS,
  THINKING_LEVEL_RANKS,
  isProviderThinkLevel,
  normalizeThinkLevel,
  type ThinkLevel,
} from "../../auto-reply/thinking.shared.js";
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import { isUnsupportedReasoningEffortParameterError } from "../failover/message-patterns.js";

export function pickFallbackThinkingLevel(params: {
  message?: string;
  model?: Parameters<typeof resolveOpenAIRequestReasoning>[0];
  attempted: Set<ThinkLevel>;
  canRetry?: (level: ThinkLevel) => boolean;
}): ThinkLevel | undefined {
  const raw = params.message?.trim() ?? "";
  if (isUnsupportedReasoningEffortParameterError(raw)) {
    return undefined;
  }
  const requiresReasoning = isReasoningConstraintErrorMessage(raw);
  if (
    !requiresReasoning &&
    !/(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i.test(
      raw,
    )
  ) {
    return undefined;
  }
  // A provider's quoted effort can contain a period, as in "provider.low".
  const fragment =
    raw.match(/supported values(?: are)?:\s*([^\r\n]+)/i)?.[1]?.split(/\.(?=\s|$)/, 1)[0] ?? "";
  const quoted = Array.from(fragment.matchAll(/['"]([^'"]+)['"]/g), ([, value]) => value);
  const supported = normalizeStringEntries(
    quoted.length > 0
      ? quoted
      : fragment
          .split(/,|\band\b/gi)
          .map((entry) => entry.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "")),
  );
  if (requiresReasoning) {
    // A mandatory endpoint gets one try at its lowest mutually supported level.
    // Never walk up the advertised list after that level has failed.
    const model = resolveOpenAIThinkingApi(params.model?.api) ? params.model : undefined;
    // A provider's identifier can be a chat alias such as "on" without
    // meaning "low". Only fold names recognized by the request encoder.
    const advertised = new Set(
      supported.map((value) =>
        model ? normalizeOpenAIReasoningEffort(value) : (normalizeThinkLevel(value) ?? value),
      ),
    );
    const wireEffort = (level: ThinkLevel) => {
      if (!model) {
        return level;
      }
      const { effort, thinkingEnabled } = resolveOpenAIRequestReasoning(model, level);
      return thinkingEnabled ? normalizeOpenAIReasoningEffort(effort ?? level) : undefined;
    };
    // Two allowed levels can encode the same effort or reverse their order.
    // Compare what the endpoint saw, keeping the logical rank for opaque names.
    let minimum: { level: ThinkLevel; effort: string; rank: number } | undefined;
    for (const level of ALL_THINKING_LEVELS) {
      if (!isProviderThinkLevel(level) || level === "off" || params.canRetry?.(level) === false) {
        continue;
      }
      const effort = wireEffort(level);
      if (!effort || effort === "off" || (advertised.size && !advertised.has(effort))) {
        continue;
      }
      const rank = THINKING_LEVEL_RANKS[ALL_THINKING_LEVELS.find((id) => id === effort) ?? level];
      if (!minimum || rank < minimum.rank) {
        minimum = { level, effort, rank };
      }
    }
    if (minimum && !Array.from(params.attempted, wireEffort).includes(minimum.effort)) {
      return minimum.level;
    }
    return undefined;
  }
  const canRetry = (level: ThinkLevel) =>
    !params.attempted.has(level) && params.canRetry?.(level) !== false;
  if (supported.length === 0) {
    return /not supported/i.test(raw) && canRetry("off") ? "off" : undefined;
  }
  for (const entry of supported) {
    const normalized = normalizeThinkLevel(entry);
    if (normalized && isProviderThinkLevel(normalized) && canRetry(normalized)) {
      return normalized;
    }
  }
  return undefined;
}
