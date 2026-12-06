import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";

export type UserTranscriptContext = {
  runtimeMessage: AgentMessage;
  transcriptMessage: AgentMessage;
  recorder?: UserTurnTranscriptRecorder;
};

export type CurrentUserTimestampMatch = {
  timestamp: number;
  text: string;
  alternateText?: string;
  runtimeTimestamp?: number;
};

export type LlmBoundaryOptions = {
  modelApi?: import("../../../llm/types.js").Api;
  sessionVersion?: number;
  appendOnlyRuntimeContext?: boolean;
  inHistorySystemUpdates?: boolean;
  timezone?: string;
  includeTimestamp?: boolean;
  projectPersistedSenderContext?: boolean;
  userTranscriptContexts?: readonly UserTranscriptContext[];
  currentUserIdempotencyKey?: string;
  currentUserTimestampOverride?: CurrentUserTimestampMatch;
  onRuntimeContextCarrierRemoved?: (removed: AgentMessage[]) => void;
};
