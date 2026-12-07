import type { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { MemoryScribeWork } from "../../knowledge-memory-scribe.js";
import { isMemoryScribeSelection } from "../../knowledge-scribe-scope.js";

export const MAX_BEFORE_AGENT_FINALIZE_REVISIONS = 3;

export type EmbeddedRunCompletionCheck = {
  /** The latest plan this run saved still lists unfinished steps; reported on the run result. */
  unfinishedPlan: boolean;
  conversationScribe?: ConversationScribeWork;
  memoryScribe?: MemoryScribeWork;
};

export type EmbeddedRunTerminalRetryState = {
  completionCheck?: EmbeddedRunCompletionCheck;
  reasoningOnlyAttempts: number;
  emptyResponseAttempts: number;
  textToolCallAttempts: number;
  pendingTextToolCallName?: string;
  missingAssistantAttempts: number;
  compactionContinuationAttempts: number;
  beforeFinalizeRevisionAttempts: number;
};

export function createEmbeddedRunTerminalRetryState(
  scribe?: unknown,
): EmbeddedRunTerminalRetryState {
  const memoryScribe = isMemoryScribeSelection(scribe)
    ? new MemoryScribeWork(scribe.sources)
    : scribe === "memory"
      ? new MemoryScribeWork()
      : undefined;
  return {
    completionCheck: {
      unfinishedPlan: false,
      ...(memoryScribe ? { memoryScribe } : {}),
    },
    reasoningOnlyAttempts: 0,
    emptyResponseAttempts: 0,
    textToolCallAttempts: 0,
    missingAssistantAttempts: 0,
    compactionContinuationAttempts: 0,
    beforeFinalizeRevisionAttempts: 0,
  };
}
