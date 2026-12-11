import { estimateTokens } from "../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { stripRuntimeContextCustomMessages } from "./internal-runtime-context.js";
import type { AgentMessage } from "./runtime/index.js";
import { stripToolResultDetails } from "./session-transcript-repair.js";

export function estimateMessagesTokens(messages: AgentMessage[]): number {
  return stripToolResultDetails(stripRuntimeContextCustomMessages(messages)).reduce(
    (sum, message) => sum + estimateTokens(message),
    0,
  );
}
