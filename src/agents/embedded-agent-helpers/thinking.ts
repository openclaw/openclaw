import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentReasoningOption } from "../../../packages/agent-core/src/reasoning.js";
import { normalizeOpenAIReasoningEffort } from "../../../packages/ai/src/providers/openai-reasoning-effort.js";
import {
  projectOpenAICompletionsEffort,
  resolveOpenAIRequestReasoning,
} from "../../../packages/ai/src/providers/openai-request-reasoning.js";
import {
  ALL_THINKING_LEVELS,
  THINKING_LEVEL_RANKS,
  isProviderThinkLevel,
  normalizeThinkLevel,
  type ThinkLevel,
} from "../../auto-reply/thinking.shared.js";
import { parseApiErrorInfo } from "../../shared/assistant-error-format.js";
import { mapThinkingLevel } from "../embedded-agent-runner/utils.js";
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import { isUnsupportedReasoningEffortParameterError } from "../failover/message-patterns.js";

export function pickFallbackThinkingLevel(params: {
  message?: string;
  model?: Parameters<typeof resolveOpenAIRequestReasoning>[0];
  attempted: Set<ThinkLevel>;
  canRetry?: (level: ThinkLevel) => boolean;
}): ThinkLevel | undefined {
  // A structured error can name the rejected parameter only in the envelope.
  // Read the alternatives from the message so adjacent fields never become levels.
  const envelope = params.message?.trim() ?? "";
  const raw = parseApiErrorInfo(envelope)?.message ?? envelope;
  if (isUnsupportedReasoningEffortParameterError(raw)) {
    return undefined;
  }
  const requiresReasoning = isReasoningConstraintErrorMessage(raw);
  if (
    !requiresReasoning &&
    !/(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i.test(
      envelope,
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
  const api = resolveOpenAIThinkingApi(params.model?.api);
  const model = api ? params.model : undefined;
  const wireEffort = (level: ThinkLevel) => {
    if (!model || !isProviderThinkLevel(level)) {
      return level;
    }
    // Agent Core can replace off with an enabled option before the transport
    // applies the model's own mapping. Retry comparisons need both steps.
    const option = resolveAgentReasoningOption(model, mapThinkingLevel(level));
    const { effort, thinkingEnabled } = resolveOpenAIRequestReasoning(model, option);
    if (!thinkingEnabled) {
      return thinkingEnabled === false ? "off" : undefined;
    }
    const value = effort ?? option ?? level;
    return normalizeOpenAIReasoningEffort(
      api === "openai-completions" ? projectOpenAICompletionsEffort(model, value) : value,
    );
  };
  // A provider may call an effort "on". Only the encoder knows whether that
  // means low, another level, or a distinct identifier on this endpoint.
  const advertised = new Set(
    supported.map((value) =>
      model ? normalizeOpenAIReasoningEffort(value) : (normalizeThinkLevel(value) ?? value),
    ),
  );
  const attempted = new Set(Array.from(params.attempted, wireEffort));
  if (!requiresReasoning && !advertised.size) {
    return /not supported/i.test(raw) && !attempted.has("off") && params.canRetry?.("off") !== false
      ? "off"
      : undefined;
  }
  const candidates = ALL_THINKING_LEVELS.filter(
    (level) => isProviderThinkLevel(level) && params.canRetry?.(level) !== false,
  ).map((level) => ({ level, effort: wireEffort(level) }));
  if (!requiresReasoning) {
    // Keep provider order and prefer the named level over equivalent aliases.
    for (const entry of advertised) {
      const value = entry === "none" ? "off" : entry;
      if (attempted.has(value)) {
        continue;
      }
      const matches = candidates.filter(({ effort }) => effort === value);
      const match = matches.find(({ level }) => level === value) ?? matches[0];
      if (match) {
        return match.level;
      }
    }
    return undefined;
  }
  // Mandatory reasoning gets one try at the lowest eligible effort, even
  // when two logical levels encode the same value or reverse their order.
  let minimum: { level: ThinkLevel; effort: string; rank: number } | undefined;
  for (const { level, effort } of candidates) {
    if (
      level === "off" ||
      !effort ||
      effort === "off" ||
      (advertised.size && !advertised.has(effort))
    ) {
      continue;
    }
    const rank = THINKING_LEVEL_RANKS[ALL_THINKING_LEVELS.find((id) => id === effort) ?? level];
    if (!minimum || rank < minimum.rank) {
      minimum = { level, effort, rank };
    }
  }
  return minimum && !attempted.has(minimum.effort) ? minimum.level : undefined;
}
