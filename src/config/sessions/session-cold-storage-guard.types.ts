import type { SessionTranscriptWriteScope } from "./session-accessor.types.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import type { SqliteSessionTurnOptions } from "./session-turn.types.js";

type SessionColdTurnGuard = {
  kind: "turn";
  sources?: SessionSourcePredicate[];
  requireActive?: boolean;
  agentId: string;
  sessionKey: string;
  options: Pick<
    SqliteSessionTurnOptions,
    | "keyFormat"
    | "expectedSessionId"
    | "selectedSessionId"
    | "selectedLifecycleRevision"
    | "expectedLifecycleRevision"
    | "expectedWriterRunId"
    | "expectedSessionState"
    | "initialSessionEntry"
  >;
};

export type SessionColdLockedGuard = {
  kind: "locked";
  agentId: string;
  sessionKey: string;
  sources: SessionSourcePredicate[];
  fence: Pick<
    SessionTranscriptWriteScope,
    | "expectedOwner"
    | "expectedLifecycleRevision"
    | "expectedWriterRunId"
    | "expectedPrimaryConversationRef"
  >;
};

export type SessionColdRestorationGuard = SessionColdTurnGuard | SessionColdLockedGuard;
