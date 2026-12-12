import { CompactionError } from "../../../../packages/agent-core/src/harness/types.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  SAFETY_MARGIN,
  compactionEstimateLimit,
  createFreshLlmBoundaryTokenEstimator,
  estimateCompactionHistoryTokens,
  estimateVariableRequestTokens,
  type FixedRequestTokenPressure,
} from "../context-token-pressure.js";
import { CHECKPOINT_BUDGET_TOKENS } from "./checkpoint.js";
import type { CompactionRequestBudget } from "./preparation.types.js";

/** Validation accepts checkpoints up to 1.5x the stated budget; ~4 chars per token. */
const CHECKPOINT_MAX_CHARS = CHECKPOINT_BUDGET_TOKENS * 1.5 * 4;

export function createCompactionRequestBudget(params: {
  contextWindow: number;
  reserveTokens: number;
  systemPrompt?: string;
  tools?: readonly { name: string; description: string; parameters: unknown }[];
  fixedTokenPressure?: FixedRequestTokenPressure;
  pendingPrompt?: string;
  pendingImageCount?: number;
  pendingUserIdempotencyKey?: string;
  pendingContextMessages?: AgentMessage[];
  pendingQueuedContextMessages?: AgentMessage[];
  pendingAdditivePrompt?: string;
}): CompactionRequestBudget {
  const estimateTokens = createFreshLlmBoundaryTokenEstimator(params);
  const fixedTokens = estimateTokens({
    messages: [],
    prompt: "",
  });
  const pendingUserTokens =
    (params.pendingPrompt ?? "") === "" && (params.pendingImageCount ?? 0) === 0
      ? 0
      : estimateTokens({
          messages: [],
          prompt: params.pendingPrompt ?? "",
          imageCount: params.pendingImageCount,
        }) - fixedTokens;
  const pendingQueuedContextTokens = estimateCompactionHistoryTokens(
    params.pendingQueuedContextMessages ?? [],
  );
  const additionalContextTokens =
    estimateCompactionHistoryTokens(params.pendingContextMessages ?? []) +
    pendingQueuedContextTokens;
  const additiveTokens = params.pendingAdditivePrompt
    ? estimateVariableRequestTokens([], params.pendingAdditivePrompt)
    : 0;
  return {
    contextWindow: params.contextWindow,
    reserveTokens: params.reserveTokens,
    fixedTokens,
    pendingUserIdempotencyKey: params.pendingUserIdempotencyKey,
    pendingTokens: pendingUserTokens + additionalContextTokens,
    pendingQueuedContextTokens,
    ...(additionalContextTokens || additiveTokens
      ? { pendingUserTokens: Math.max(0, pendingUserTokens - additiveTokens) }
      : {}),
  };
}

export function estimateCompactedRequestTokens(
  messages: AgentMessage[],
  budget: CompactionRequestBudget,
): number {
  return (
    budget.fixedTokens + budget.pendingTokens + estimateCompactionHistoryTokens(messages, budget)
  );
}

/** Lazy scalar estimates preserve the public array estimator's short-circuit call order. */
export function assertCompactionRequestCanFitFromTokens(
  historyTokens: number | (() => number),
  budget: CompactionRequestBudget | undefined,
  hasCompactableHistory: boolean,
): void {
  if (!budget) {
    return;
  }
  const hardLimit = compactionEstimateLimit(budget.contextWindow);
  // Try useful history reduction for pending input; only fixed overhead is unreclaimable here.
  if (hasCompactableHistory && budget.fixedTokens <= hardLimit) {
    return;
  }
  const retainedTokens = typeof historyTokens === "function" ? historyTokens() : historyTokens;
  if (budget.fixedTokens + budget.pendingTokens + retainedTokens > hardLimit) {
    throw new Error(
      `The estimated foreground request budget still exceeds the ${budget.contextWindow}-token model window ` +
        `(fixed instructions and tools: ${budget.fixedTokens}; pending input: ${budget.pendingTokens}; retained history: ${retainedTokens}). ` +
        "No further history compaction can make this request fit. Use /context detail to reduce fixed context, shorten the request, or select a larger-context model.",
    );
  }
}

export function resolveCompactionRetentionBudgetFromTokens(
  budget: CompactionRequestBudget,
  historyTokens: number | (() => number),
) {
  const requiredTokens = budget.fixedTokens + budget.pendingTokens;
  const preferredTokens = budget.contextWindow - budget.reserveTokens - requiredTokens;
  // All compaction costs include the safety margin.
  const hardTokens = compactionEstimateLimit(budget.contextWindow) - requiredTokens;
  const shrinkingLimit = () =>
    Math.min(
      hardTokens,
      (typeof historyTokens === "function" ? historyTokens() : historyTokens) - 1,
    );
  const maxTokens = preferredTokens > 0 ? hardTokens : shrinkingLimit();
  const summaryTokens = estimateCompactionHistoryTokens([
    {
      role: "compactionSummary",
      // The cut keeps room for a checkpoint at its validated ceiling.
      summary: "x".repeat(CHECKPOINT_MAX_CHARS),
      tokensBefore: 0,
      timestamp: 0,
    },
  ]);
  return {
    maxTokens,
    // The cut first fits one complete entry (or tool exchange), then reserves
    // both the summary and the preferred output room before keeping more history.
    reserveTokens: summaryTokens + (preferredTokens > 0 ? maxTokens - preferredTokens : 0),
    replacementLimit(emptyRequestTokens: number) {
      if (preferredTokens <= 0) {
        return requiredTokens + maxTokens;
      }
      const preferredLimit = requiredTokens + preferredTokens;
      // Leave the summary one token plus the independent rounding allowance.
      if (Math.floor((preferredLimit - emptyRequestTokens) / SAFETY_MARGIN) > 1) {
        return preferredLimit;
      }
      const limit = requiredTokens + shrinkingLimit();
      if (emptyRequestTokens > limit) {
        throw new CompactionError(
          "summarization_failed",
          "No complete recent message fits in a smaller foreground request, even with an empty summary. Reduce the request or select a larger context window.",
        );
      }
      return limit;
    },
  };
}
