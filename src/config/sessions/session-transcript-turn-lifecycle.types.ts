import type { InternalSessionEntry as SessionEntry, PersistedSessionRunStatus } from "./types.js";

export type SessionLifecycleRevisionExpectation = string | null;

export type SessionTranscriptTurnExpectedState = {
  expectedWriterRunId?: string;
} & (
  | { pendingShellCall: { runId: string; key: string } }
  | {
      pendingFinalDelivery?: SessionEntry["pendingFinalDelivery"] | null;
      abortedLastRun: boolean | undefined;
      status: PersistedSessionRunStatus | undefined;
    }
);

export type SessionTranscriptTurnLifecyclePatch = {
  activeWriterRunId?: SessionEntry["activeWriterRunId"];
  abortedLastRun?: boolean;
  endedAt?: number;
  lifecycleRunId?: SessionEntry["lifecycleRunId"];
  lifecycleRestartScope?: SessionEntry["lifecycleRestartScope"];
  resumeAfterRestart?: SessionEntry["resumeAfterRestart"];
  lastRunId?: SessionEntry["lastRunId"];
  lastRunError?: SessionEntry["lastRunError"];
  lastInteractionAt?: number;
  lastActivityAt?: number;
  pendingFinalDelivery?: SessionEntry["pendingFinalDelivery"];
  runtimeMs?: number;
  startedAt?: number;
  status?: PersistedSessionRunStatus;
  updatedAt?: number;
};
