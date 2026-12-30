import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { CompactionError } from "../../../../packages/agent-core/src/harness/types.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  SAFETY_MARGIN,
  compactionEstimateLimit,
  createFreshLlmBoundaryTokenEstimator,
  estimateCompactionHistoryTokens,
  estimateJsonPayloadTokenPressure,
  estimateVariableRequestTokens,
  type FixedRequestTokenPressure,
} from "../context-token-pressure.js";
import { CHECKPOINT_BUDGET_TOKENS } from "./checkpoint.js";
import type { CompactionRequestBudget, CompactionTransportBudget } from "./preparation.types.js";

const CHECKPOINT_MAX_CHARS = CHECKPOINT_BUDGET_TOKENS * 1.5 * 4;

export function readCompactionOutputLimit(
  limit: Awaited<ReturnType<NonNullable<CompactionTransportBudget["resolveOutputTokens"]>>>,
) {
  const { maxTokens, contextWindow, outputClamp, omitsResponseFormat, additionalInput } =
    limit !== null && typeof limit === "object" ? limit : { maxTokens: limit };
  return {
    contextWindow,
    replyTokens: asPositiveFiniteNumber(maxTokens),
    replyUnverified: maxTokens === null,
    outputClamp,
    omitsResponseFormat,
    additionalInputTokens:
      additionalInput === undefined
        ? 0
        : Math.ceil(estimateJsonPayloadTokenPressure(additionalInput) * SAFETY_MARGIN),
  };
}

export function requiredReplyTokens(
  window: number,
  { replyTokens, outputClamp }: Pick<CompactionTransportBudget, "replyTokens" | "outputClamp">,
) {
  if (!outputClamp || replyTokens === undefined) {
    return replyTokens;
  }
  const minimum = Math.min(replyTokens, outputClamp.minimumTokens);
  // A fixed override reaches the wire even if a smaller serving window is
  // invisible to the encoder. Its extra headroom counts only toward its floor.
  if (outputClamp.fixedTokens !== undefined) {
    const headroom = Math.max(0, outputClamp.contextWindow - window);
    return Math.max(outputClamp.fixedTokens, minimum - headroom);
  }
  return outputClamp.contextWindow === window ? minimum : replyTokens;
}

export function createCompactionRequestBudget(
  params: CompactionTransportBudget & {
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
  },
): CompactionRequestBudget {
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
  const replyTokens = requiredReplyTokens(params.contextWindow, params);
  return {
    contextWindow: params.contextWindow,
    ...(replyTokens === undefined ? {} : { replyTokens }),
    reserveTokens: params.reserveTokens,
    fixedTokens: fixedTokens + (params.additionalInputTokens ?? 0),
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

function compactionInputLimit(budget: CompactionRequestBudget) {
  return budget.replyTokens === undefined
    ? compactionEstimateLimit(budget.contextWindow)
    : budget.contextWindow - budget.replyTokens;
}

export function assertCompactionRequestCanFitFromTokens(
  historyTokens: number | (() => number),
  budget: CompactionRequestBudget | undefined,
  hasCompactableHistory: boolean,
): void {
  if (!budget) {
    return;
  }
  const hardLimit = compactionInputLimit(budget);
  if (hardLimit <= 0 && budget.replyTokens !== undefined) {
    throw new CompactionError(
      "summarization_failed",
      "No complete recent message fits beside the reserved reply. Reduce the reply limit or select a larger context window.",
    );
  }
  if (hasCompactableHistory && budget.fixedTokens <= hardLimit) {
    return;
  }
  const retainedTokens = typeof historyTokens === "function" ? historyTokens() : historyTokens;
  if (budget.fixedTokens + budget.pendingTokens + retainedTokens > hardLimit) {
    const reply = budget.replyTokens ? `, reserved reply: ${budget.replyTokens}` : "";
    throw new Error(
      `The estimated foreground request budget still exceeds the ${budget.contextWindow}-token model window ` +
        `(fixed instructions and tools: ${budget.fixedTokens}, pending input: ${budget.pendingTokens}, retained history: ${retainedTokens}${reply}). ` +
        "No further history compaction can make this request fit. Use /context detail to reduce fixed context, shorten the request, or select a larger-context model.",
    );
  }
}

export function resolveCompactionRetentionBudgetFromTokens(
  budget: CompactionRequestBudget,
  historyTokens: number | (() => number),
) {
  const requiredTokens = budget.fixedTokens + budget.pendingTokens;
  const hardTokens = compactionInputLimit(budget) - requiredTokens;
  const preferredTokens = Math.min(
    budget.contextWindow - budget.reserveTokens - requiredTokens,
    hardTokens,
  );
  const shrinkingLimit = () =>
    Math.min(
      hardTokens,
      (typeof historyTokens === "function" ? historyTokens() : historyTokens) - 1,
    );
  const maxTokens = preferredTokens > 0 ? hardTokens : shrinkingLimit();
  const summaryTokens = estimateCompactionHistoryTokens([
    {
      role: "compactionSummary",
      summary: "x".repeat(CHECKPOINT_MAX_CHARS),
      tokensBefore: 0,
      timestamp: 0,
    },
  ]);
  return {
    maxTokens,
    reserveTokens: summaryTokens + (preferredTokens > 0 ? maxTokens - preferredTokens : 0),
    replacementLimit(emptyRequestTokens: number) {
      if (preferredTokens <= 0) {
        return requiredTokens + maxTokens;
      }
      const preferredLimit = requiredTokens + preferredTokens;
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
