import type { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { createMemoryScribeWork, type MemoryScribeWork } from "../../knowledge-memory-scribe.js";
import {
  createUncheckedFileChanges,
  type UncheckedFileChanges,
} from "../../unchecked-file-changes.js";

export const MAX_BEFORE_AGENT_FINALIZE_REVISIONS = 3;

export type EmbeddedRunCompletionCheck = {
  unfinishedPlan: boolean;
  conversationScribe?: ConversationScribeWork;
  memoryScribe?: MemoryScribeWork;
  uncheckedFileChanges?: UncheckedFileChanges;
};

export type EmbeddedRunTerminalRetryState = {
  completionCheck?: EmbeddedRunCompletionCheck;
  reasoningOnlyAttempts: number;
  emptyResponseAttempts: number;
  textToolCallAttempts: number;
  pendingTextToolCallName?: string;
  allowLiteralTextToolCallConfirmation?: boolean;
  missingAssistantAttempts: number;
  compactionContinuationAttempts: number;
  beforeFinalizeRevisionAttempts: number;
};

export function createEmbeddedRunTerminalRetryState(
  scribe?: unknown,
): EmbeddedRunTerminalRetryState {
  const memoryScribe = createMemoryScribeWork(scribe);
  return {
    completionCheck: {
      unfinishedPlan: false,
      uncheckedFileChanges: createUncheckedFileChanges(),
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
