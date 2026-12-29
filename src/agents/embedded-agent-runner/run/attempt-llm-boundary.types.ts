import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";

export const admittedInput = Symbol("admittedInput");

export type UserTranscriptContext = {
  runtimeMessage: AgentMessage;
  projectionId?: symbol;
  transcriptMessage: AgentMessage;
  recorder?: UserTurnTranscriptRecorder;
  timestampedExcerpt?: string;
};

export type CurrentUserTimestampMatch = {
  timestamp: number;
  text: string;
  alternateText?: string;
  runtimeTimestamp?: number;
};

export type LlmBoundaryOptions = {
  supportsTurnInstructionReferences?: boolean;
  sessionVersion?: number;
  timezone?: string;
  includeTimestamp?: boolean;
  projectPersistedSenderContext?: boolean;
  userTranscriptContexts?: readonly UserTranscriptContext[];
  currentUserTimestampOverride?: CurrentUserTimestampMatch;
};
