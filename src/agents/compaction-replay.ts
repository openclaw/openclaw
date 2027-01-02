import { markCompactedSearchReplay } from "@openclaw/ai/internal/shared";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stripStaleAssistantUsageBeforeLatestCompaction } from "./compaction-usage.js";
import { dropStaleThinking } from "./embedded-agent-runner/thinking-replay.js";
import type { AgentMessage } from "./runtime/index.js";

export function applySearchReplayCutoff(message: AgentMessage, cutoffs: unknown): AgentMessage {
  return message.role === "assistant" ? markCompactedSearchReplay(message, cutoffs) : message;
}

export function sanitizeCompactionReplayMessages(
  messages: AgentMessage[],
  options?: { preserveSignedThinking?: boolean },
): AgentMessage[] {
  const summary = messages.findLast((message) => message.role === "compactionSummary");
  const cutoffs = asOptionalRecord(summary?.details)?.searchReplayCutoffs;
  const visible =
    cutoffs === undefined
      ? messages
      : messages.map((message) => applySearchReplayCutoff(message, cutoffs));
  return dropStaleThinking(stripStaleAssistantUsageBeforeLatestCompaction(visible), {
    preserveSigned: options?.preserveSignedThinking,
  });
}
