import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  isProviderThinkLevel,
  normalizeThinkLevel,
  type ThinkLevel,
} from "../../auto-reply/thinking.shared.js";
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import { isUnsupportedReasoningEffortParameterError } from "../failover/message-patterns.js";

export function pickFallbackThinkingLevel(params: {
  message?: string;
  attempted: Set<ThinkLevel>;
}): ThinkLevel | undefined {
  const raw = params.message?.trim() ?? "";
  if (isUnsupportedReasoningEffortParameterError(raw)) {
    return undefined;
  }
  const requiresReasoning = isReasoningConstraintErrorMessage(raw);
  // Model identifiers can contain these words; require a parameter or reasoning constraint.
  if (
    !requiresReasoning &&
    !/(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i.test(
      raw,
    )
  ) {
    return undefined;
  }
  // Mandatory-reasoning endpoints need the smallest enabled level, never off.
  if (requiresReasoning && !params.attempted.has("minimal")) {
    return "minimal";
  }
  // llama-server reports "supported levels: low, high, xhigh; recent stderr: ...".
  const fragment = raw.match(/supported (?:values|levels)(?: are)?:\s*([^\n.;]+)/i)?.[1] ?? "";
  const quoted = Array.from(fragment.matchAll(/['"]([^'"]+)['"]/g), ([, value]) => value);
  const supported = normalizeStringEntries(
    quoted.length > 0
      ? quoted
      : fragment.split(/,|\band\b/gi).map((entry) => entry.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, "")),
  );
  if (supported.length === 0) {
    return /not supported/i.test(raw) && !params.attempted.has("off") ? "off" : undefined;
  }
  for (const entry of supported) {
    const normalized = normalizeThinkLevel(entry);
    if (normalized && isProviderThinkLevel(normalized) && !params.attempted.has(normalized)) {
      return normalized;
    }
  }
  return undefined;
}
