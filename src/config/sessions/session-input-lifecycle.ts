import type {
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";

export type SessionInputLifecycleAdmission = {
  expectedState: SessionTranscriptTurnExpectedState;
  lifecycle: SessionTranscriptTurnLifecyclePatch;
};
