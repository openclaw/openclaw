import { markCompactedSearchReplay } from "@openclaw/ai/internal/shared";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stripStaleAssistantUsageBeforeLatestCompaction } from "./compaction-usage.js";
import { dropStaleThinking } from "./embedded-agent-runner/thinking-replay.js";
import type { AgentMessage } from "./runtime/index.js";

export function applySearchReplayCutoff(message: AgentMessage, through: unknown): AgentMessage {
  return typeof through === "number" && message.role === "assistant" && message.timestamp <= through
    ? markCompactedSearchReplay(message)
    : message;
}

export function sanitizeCompactionReplayMessages(
  messages: AgentMessage[],
  options?: { preserveSignedThinking?: boolean },
): AgentMessage[] {
  const summary = messages.findLast((message) => message.role === "compactionSummary");
  const through = asOptionalRecord(summary?.details)?.discardSearchReplayThrough;
  const visible =
    through === undefined
      ? messages
      : messages.map((message) => applySearchReplayCutoff(message, through));
  return dropStaleThinking(stripStaleAssistantUsageBeforeLatestCompaction(visible), {
    preserveSigned: options?.preserveSignedThinking,
  });
}
