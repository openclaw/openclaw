import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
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
    const advertised = supported.map(normalizeThinkLevel);
    const minimum = ALL_THINKING_LEVELS.filter(isProviderThinkLevel)
      .toSorted((a, b) => THINKING_LEVEL_RANKS[a] - THINKING_LEVEL_RANKS[b])
      .find(
        (level) =>
          level !== "off" &&
          (!advertised.length || advertised.includes(level)) &&
          params.canRetry?.(level) !== false,
      );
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
