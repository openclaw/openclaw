import { stripStaleAssistantUsageBeforeLatestCompaction } from "./compaction-usage.js";
import { dropStaleThinking } from "./embedded-agent-runner/thinking-replay.js";
import type { AgentMessage } from "./runtime/index.js";

/** Keep every transcript rebuild safe for the next provider request. */
export function sanitizeCompactionReplayMessages(
  messages: AgentMessage[],
  options?: { preserveSignedThinking?: boolean },
): AgentMessage[] {
  return dropStaleThinking(stripStaleAssistantUsageBeforeLatestCompaction(messages), {
    preserveSigned: options?.preserveSignedThinking,
  });
}
