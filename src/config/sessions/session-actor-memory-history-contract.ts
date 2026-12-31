import type {
  SessionTranscriptProjectionSelection,
  SessionTranscriptProjectionSelectionResults,
} from "../../gateway/session-transcript-read.types.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type {
  SessionTranscriptRawDeltaLimits,
  SessionTranscriptRawDeltaResult,
  SessionTranscriptVisibleMessageDeltaLimits,
  SessionTranscriptVisibleMessageDeltaResult,
} from "./session-accessor.types.js";
import type {
  SessionActorMemoryHistoryFactsReads,
  SessionActorMemoryAnchorReads,
} from "./session-actor-memory-history-facts-contract.js";
import type {
  SessionContextSeedRequest,
  PreparedSessionTranscriptHydration,
  SessionModelContextLimits,
  SessionTranscriptModelContext,
  SessionTranscriptContextSnapshot,
  SessionTranscriptContextSelection,
} from "./session-history-read.types.js";
import type {
  SessionTranscriptReplayGroup,
  SessionTranscriptReplaySelection,
} from "./session-transcript-replay.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";

type Target = { sessionId?: string; admission?: UserTurnTranscriptAdmissionReceipt };
type ProjectionReads = {
  [Key in keyof SessionTranscriptProjectionSelectionResults as `session.history.${Key}`]: {
    input: Target & Omit<Extract<SessionTranscriptProjectionSelection, { kind: Key }>, "kind">;
    output: Key extends "by-ids"
      ? {
          results: SessionTranscriptProjectionSelectionResults[Key];
          inputs: SessionActorMemoryHistoryFactsReads["session.history.visibility-inputs"]["output"];
        }
      : SessionTranscriptProjectionSelectionResults[Key];
  };
};

export type SessionActorMemoryHistoryReads = ProjectionReads &
  SessionActorMemoryHistoryFactsReads &
  SessionActorMemoryAnchorReads & {
    "session.history.replay-groups": {
      input: Target & { selection: SessionTranscriptReplaySelection };
      output: SessionTranscriptReplayGroup[];
    };
    "session.history.hydrate": {
      input: Target & { limits?: SessionTranscriptContextSelection; maxEventBytes?: number };
      output: PreparedSessionTranscriptHydration;
    };
    "session.history.context-messages": {
      input: Target & { seed?: SessionContextSeedRequest };
      output: SessionTranscriptContextSnapshot;
    };
    "session.history.context": {
      input: Target & { through?: TranscriptEntryAnchor; limits?: SessionModelContextLimits };
      output: SessionTranscriptModelContext;
    };
    "session.history.raw-delta": {
      input: Target & { limits: SessionTranscriptRawDeltaLimits };
      output: SessionTranscriptRawDeltaResult;
    };
    "session.history.visible-delta": {
      input: Target & { limits: SessionTranscriptVisibleMessageDeltaLimits };
      output: SessionTranscriptVisibleMessageDeltaResult;
    };
  };
export type SessionActorMemoryHistoryQuery = {
  [Key in keyof SessionActorMemoryHistoryReads]: {
    type: Key;
    input: SessionActorMemoryHistoryReads[Key]["input"];
  };
}[keyof SessionActorMemoryHistoryReads];
