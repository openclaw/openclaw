import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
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
  const fragment = raw.match(/supported values(?: are)?:\s*([^\n.]+)/i)?.[1] ?? "";
  const quoted = Array.from(fragment.matchAll(/['"]([^'"]+)['"]/g), ([, value]) => value);
  const supported = normalizeStringEntries(
    quoted.length > 0
      ? quoted
      : fragment.split(/,|\band\b/gi).map((entry) => entry.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, "")),
  );
  if (requiresReasoning) {
    // A mandatory endpoint gets one try at its lowest mutually supported level.
    // Never walk up the advertised list after that level has failed.
    const advertised = supported.map((value) => normalizeThinkLevel(value) ?? value);
    const { model } = params;
    const accepts = (level: ThinkLevel) => {
      if (level === "off" || params.canRetry?.(level) === false) {
        return false;
      }
      // An endpoint can advertise its wire name instead of the saved level.
      // Use the request encoder's precedence for account and model mappings.
      if (model && resolveOpenAIThinkingApi(model.api)) {
        const { effort, thinkingEnabled } = resolveOpenAIRequestReasoning(model, level);
        if (!thinkingEnabled) {
          return false;
        }
        return (
          !advertised.length || advertised.includes(normalizeThinkLevel(effort) ?? effort ?? level)
        );
      }
      return !advertised.length || advertised.includes(level);
    };
    const minimum = ALL_THINKING_LEVELS.filter(isProviderThinkLevel)
      .toSorted((a, b) => THINKING_LEVEL_RANKS[a] - THINKING_LEVEL_RANKS[b])
      .find(accepts);
    return minimum && !params.attempted.has(minimum) ? minimum : undefined;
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
