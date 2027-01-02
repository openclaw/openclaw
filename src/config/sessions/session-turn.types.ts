import type {
  ClientVoiceRunBinding,
  ClientVoiceSessionRecord,
} from "../../talk/client-voice-session-store.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import type {
  ResolvedSessionTranscriptRuntimeTarget,
  SessionTranscriptTurnMessageAppend,
  SessionTranscriptWriteScope,
  SessionTranscriptTurnPersistOptions,
  TranscriptMessageAppendResult,
} from "./session-accessor.types.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type {
  SessionPendingInputWorkerFacts,
  SessionPendingInputWorkerReceipt,
} from "./session-pending-input.types.js";
import type {
  PreparedSessionSourceAuthority,
  SessionSourcePredicate,
} from "./session-source-authority.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type {
  SessionLifecycleRevisionExpectation,
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";
import type { SessionEntry } from "./types.js";
export type SqliteExpectedSessionTranscriptTurnResult = {
  runtimeTarget?: ResolvedSessionTranscriptRuntimeTarget;
  voiceSession?: ClientVoiceSessionRecord;
  transcriptVersion?: SessionTranscriptContextVersion;
  appendedMessages: TranscriptMessageAppendResult<unknown>[];
  rejectedReason?: "session-rebound";
  predicateSkipped?: boolean;
  sessionEntry: SessionEntry | undefined;
  sessionFile: string;
};

export type SqliteSessionTurnOptions = {
  resolveRuntimeTarget?: true;
  voiceTranscript?: ClientVoiceRunBinding & { failureKey: string; role: "user" | "assistant" };
  ownerSource?: PreparedSessionSourceAuthority;
  workerPrepared?: true;
  assertCurrent?: () => void;
  acceptedResultGuard?: SessionTranscriptTurnPersistOptions["acceptedResultGuard"];
  atomicGroup?: boolean;
  groupCommit?: true;
  keyFormat?: "agent-qualified";
  config?: OpenClawConfig;
  cwd?: string;
  expectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
  expectedRequestedRow?: SessionTranscriptTurnPersistOptions["expectedRequestedRow"];
  expectedWriterRunId?: SessionTranscriptTurnExpectedState["expectedWriterRunId"];
  expectedOwner?: SessionTranscriptWriteScope["expectedOwner"];
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  expectedSessionId: string;
  selectedSessionId?: string | null;
  selectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
  initialSessionEntry?: SessionEntry;
  messages: readonly SessionTranscriptTurnMessageAppend[];
  onMessageCommitted?: SessionTranscriptTurnPersistOptions["onMessageCommitted"];
  onCommittedSource?: (source: CapturedSessionEntryReadSource, entry: SessionEntry) => void;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  sessionFile: string;
  touchSessionEntry?: boolean;
};

export type SessionTurnPlan = {
  agentId: string;
  sessionKey: string;
  prepareColdTranscript?: true;
  options: Omit<
    SqliteSessionTurnOptions,
    | "messages"
    | "onMessageCommitted"
    | "onCommittedSource"
    | "assertCurrent"
    | "config"
    | "ownerSource"
    | "groupCommit"
  > & {
    messages: Array<
      Omit<
        SessionTranscriptTurnMessageAppend,
        | "config"
        | "shouldAppend"
        | "shouldAppendInTransaction"
        | "prepareMessageAfterIdempotencyCheck"
        | "beforeFreshMessageCommit"
        | "prepareMentionInvitation"
        | "workerPreparation"
        | "preparation"
      > & {
        preparationVersion?: SessionTranscriptContextVersion;
        sources?: SessionSourcePredicate[];
        freshGuard?: true;
        preparedMessage?: {
          prepared: boolean;
          message: unknown;
        };
      }
    >;
  };
  ownerSources?: SessionSourcePredicate[];
  custody?: SessionPendingInputWorkerFacts;
  relocation?: string;
};
export type SessionTurnCommitted = {
  kind: "session-turn";
  result: SqliteExpectedSessionTranscriptTurnResult;
  sequences: Array<number | undefined>;
  projectionNeedsReconcile: boolean;
  custody?: SessionPendingInputWorkerReceipt;
  authority?: import("./session-pending-input-authority.js").SessionPendingInputAuthorityFacts;
  publication?: SessionEntryReplacementPublication;
};
export type SessionTurnGroupCommitted = {
  kind: "session-turn-group";
  turns: Omit<SessionTurnCommitted, "publication">[];
  publication?: SessionEntryReplacementPublication;
};
