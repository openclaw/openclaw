import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { estimateMessagesTokens } from "../../agents/compaction-planning.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { resolveFreshSessionTotalTokens, type SessionEntry } from "../../config/sessions.js";
import type { TranscriptTokenEstimate } from "./agent-runner-memory-transcript-context.js";

export { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";

export function resolveProjectedPromptTokens(
  persistedPromptTokens: number | undefined,
  promptTokenEstimate: number | undefined,
  transcript: TranscriptTokenEstimate | undefined,
): number {
  const contextTokens = persistedPromptTokens ?? transcript?.contextTokens;
  return contextTokens === undefined
    ? 0
    : Math.max(0, contextTokens) + Math.max(0, promptTokenEstimate ?? 0);
}

export function estimatePromptTokensForMemoryFlush(prompt?: string): number | undefined {
  const trimmed = normalizeOptionalString(prompt);
  if (!trimmed) {
    return undefined;
  }
  const message: AgentMessage = { role: "user", content: trimmed, timestamp: Date.now() };
  return Math.ceil(estimateMessagesTokens([message]));
}

export function shouldRunPreflightCompaction(params: {
  entry?: Pick<SessionEntry, "totalTokens" | "totalTokensFresh" | "totalTokensVersion">;
  /**
   * Optional projected token count override for pre-run compaction gating.
   * When provided, this value is treated as a fresh estimate and used instead
   * of any cached SessionEntry total.
   */
  tokenCount?: number;
  threshold: number;
}): boolean {
  if (!params.entry) {
    return false;
  }
  const projectedTokens = asPositiveFiniteNumber(params.tokenCount);
  const totalTokens =
    projectedTokens === undefined
      ? resolveFreshSessionTotalTokens(params.entry)
      : Math.floor(projectedTokens);
  return totalTokens !== undefined && params.threshold > 0 && totalTokens >= params.threshold;
}

/** One flush per compaction cycle, regardless of token or transcript-size trigger. */
export function hasAlreadyFlushedForCurrentCompaction(
  entry: Pick<SessionEntry, "compactionCount" | "memoryFlush">,
): boolean {
  const compactionCount = entry.compactionCount ?? 0;
  return entry.memoryFlush?.compactionCount === compactionCount;
}
