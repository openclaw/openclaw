import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { AgentRunTerminalOutcome } from "../agents/agent-run-terminal-outcome.types.js";
import type { SessionInputLifecycleAdmission } from "../config/sessions/session-input-lifecycle.js";
import type { SessionMessageRewriteResult } from "../config/sessions/session-message-rewrite.types.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import type { PreparedSessionMentionInvitation } from "../config/sessions/session-sharing-authority.types.js";
import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type {
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "../config/sessions/session-transcript-turn-lifecycle.types.js";
import type {
  TranscriptEntryAnchor,
  TranscriptTurnAdmission,
} from "../config/sessions/transcript-entry-anchor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PersistedUserTurnMessage, UserTurnInput } from "./user-turn-input.types.js";

export type NativeSteerInputIdentity = Readonly<{
  importedFrom: string;
  externalId: string;
  cliSessionId: string;
}>;

export type UserTurnTranscriptUpdateMode = "inline" | "none";

export type UserTurnMessagePersistenceParams = {
  input?: UserTurnInput;
  message?: PersistedUserTurnMessage;
  sessionId?: string;
  agentId?: string;
  sessionKey?: string;
  cwd?: string;
  config?: unknown;
  updateMode?: UserTurnTranscriptUpdateMode;
  beforeMessageWrite?: UserTurnBeforeMessageWrite;
};

type UserTurnBeforeMessageWrite = (params: {
  message: PersistedUserTurnMessage;
  agentId?: string;
  sessionKey?: string;
}) => AgentMessage | null;

export type UserTurnTranscriptTarget = {
  sessionId: string;
  expectedSessionId?: string;
  initialSessionEntry?: SessionEntry;
  sessionKey: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  agentId: string;
  threadId?: string | number;
  cwd?: string;
  config?: OpenClawConfig;
  beforeMessageWrite?: UserTurnBeforeMessageWrite;
};

export type UserTurnTranscriptAdmissionReceipt = TranscriptTurnAdmission;

export type UserTurnOriginalInputCommit = Readonly<{
  message: PersistedUserTurnMessage;
  anchor: TranscriptEntryAnchor;
  sessionOccurrence?: Pick<SessionEntry, "lifecycleRevision">;
}>;

export type UserTurnTranscriptAnnotation = Readonly<{
  mirrorIdentity: string;
  upstreamUserText: string;
  mirrorOrigin: string;
  mirrorSourceFingerprint: string;
}>;

export type UserTurnCollectedInputCommit = UserTurnOriginalInputCommit &
  Readonly<{
    collection: { sourceIndex: number; sourceCount: number; sourceContentsUnchanged: boolean };
  }>;

export type UserTurnTranscriptPersistResult = {
  appended?: boolean;
  sessionFile: string;
  sessionEntry: SessionEntry | undefined;
  messageId: string;
  message: PersistedUserTurnMessage;
  admission: UserTurnTranscriptAdmissionReceipt;
};

export type UserTurnTranscriptTargetResolver =
  | UserTurnTranscriptTarget
  | (() => UserTurnTranscriptTarget | undefined | Promise<UserTurnTranscriptTarget | undefined>);

export type UserTurnCommittedEntry = {
  entryId: string;
  target: Pick<TranscriptEntryAnchor, "agentId" | "sessionId" | "sessionKey" | "storePath">;
};

export type PersistUserTurnTranscriptParams = UserTurnTranscriptTarget & {
  prepareMentionInvitation?: (
    message: PersistedUserTurnMessage,
  ) => PreparedSessionMentionInvitation | undefined;
  beforeFreshMessageCommit?: SessionSourceAssertion;
  input?: UserTurnInput;
  message?: PersistedUserTurnMessage;
  logicalTurnId?: string;
  updateMode?: UserTurnTranscriptUpdateMode;
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  onOriginalInputCommitted?: (commit: UserTurnOriginalInputCommit) => void;
};

type UserTurnInputResolver = () => UserTurnInput | undefined | Promise<UserTurnInput | undefined>;

export type CreateUserTurnTranscriptRecorderParams = {
  inputAlreadyAccepted?: boolean;
  prepareMentionInvitation?: (
    message: PersistedUserTurnMessage,
  ) => PreparedSessionMentionInvitation | undefined;
  pendingInputRequestFingerprint?: string;
  reclaimCancelledSourceTurn?: boolean;
  trackInputCompletion?: boolean;
  pendingInputReplaySourceSessionKeys?: readonly string[];
  pendingInputSources?: readonly UserTurnTranscriptRecorder[];
  /** Original source bytes remain represented in this collected input. */
  pendingInputSourcesAreLossless?: true;
  input?: UserTurnInput;
  message?: PersistedUserTurnMessage;
  resolveInput?: UserTurnInputResolver;
  target: UserTurnTranscriptTargetResolver;
  updateMode?: UserTurnTranscriptUpdateMode;
  beforeMessageWrite?: UserTurnBeforeMessageWrite;
  errorContext?: string;
  assertOriginalInputCommit?: SessionSourceAssertion;
  onPersistenceError?: (error: unknown) => void;
  onMessagePersisted?: (message: PersistedUserTurnMessage) => void | Promise<void>;
  onInputSubmitted?: () => void | Promise<void>;
  onApprovedMessagePersisted?: (message: PersistedUserTurnMessage) => void | Promise<void>;
  /** The collected aggregate was committed with this source as a member. */
  onCollectedInputCommitted?: (commit: UserTurnCollectedInputCommit) => void;
  onOriginalInputCommitted?: (commit: UserTurnOriginalInputCommit) => void;
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
};

type UserTurnPersistenceOptions = {
  target?: UserTurnTranscriptTargetResolver;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  storageTarget?: Readonly<
    Pick<UserTurnTranscriptTarget, "agentId" | "sessionKey" | "sessionId"> & { storePath: string }
  >;
  updateMode?: UserTurnTranscriptUpdateMode;
  cwd?: string;
};

export type PreparedModelPromptProjection = {
  intent: { anchor: TranscriptEntryAnchor; text: string };
  onCommitted: (result: SessionMessageRewriteResult | null) => Promise<PersistedUserTurnMessage>;
};

export type VoiceTranscriptRedelivery = {
  transcript: string;
  restore: (original: string) => void;
};

export type UserTurnTranscriptRecorder = {
  readonly message: PersistedUserTurnMessage | undefined;
  recordAudioApiKeyFailures?: (
    failures: readonly { reference: string; provider: string }[],
  ) => Promise<void>;
  resolveMessage: () => Promise<PersistedUserTurnMessage | undefined>;
  assertOriginalInputCommit?: SessionSourceAssertion;
  prepareQueuedMessage?: (
    signal: AbortSignal,
    batchStartedAt?: number,
  ) => Promise<
    | {
        edited?: { prompt: string; transcriptPrompt?: string; summaryLine: string };
        finish: (accepted: boolean) => void;
      }
    | undefined
  >;
  stageApproved?: (options: {
    runId: string;
    voiceRedelivery?: VoiceTranscriptRedelivery;
    recoverySource?: import("../gateway/operator-run-recovery-source.codec.js").QueuedOperatorRecoverySource;
    scriptWakeOrigin?: import("../auto-reply/reply/session-event-contract.js").ScriptWakeOrigin;
    recoverQueuedInput?: Pick<
      import("../config/sessions/session-pending-input.types.js").SessionPendingInputRow,
      "input_id" | "request_hash" | "message_json"
    >;
    retryCancelled?: boolean;
    storageTarget?: UserTurnPersistenceOptions["storageTarget"];
    lifecycleAdmission?: SessionInputLifecycleAdmission;
    assertCurrent: () => void;
    assertAdmittedCurrent?: () => void;
    assertCompletionCurrent?: () => void;
    authority?: import("../config/sessions/session-pending-input-authority.js").SessionPendingInputAuthority;
  }) => Promise<boolean>;
  getProcessingCompletion?: () => AgentRunTerminalOutcome | undefined;
  /** @deprecated Await completeProcessingAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  completeProcessing?: (outcome: AgentRunTerminalOutcome) => AgentRunTerminalOutcome | undefined;
  completeProcessingAsync?: (
    outcome: AgentRunTerminalOutcome,
  ) => Promise<AgentRunTerminalOutcome | undefined>;
  getPendingInputMessage?: () => PersistedUserTurnMessage | undefined;
  isPendingInputConsumed?: () => boolean;
  validateCommittedReplay?: () => Promise<void>;
  withPendingInput?: <T>(run: () => T) => T;
  withPendingInputCurrent?: <T>(run: () => T) => Promise<Awaited<T>>;
  assertPendingInputLifetimeCurrent?: () => void;
  finishPendingInput?: (
    disposition: "cancelled" | "interrupted",
    endCause: SessionPendingInputEndCause,
  ) => void;
  releasePendingInput?: () => void;
  relinquishPendingInput?: () => void;
  waitForPendingInputSettlement?: () => Promise<void>;
  replaceTextBeforePersistence?: (text: string) => void;
  confirmSteerTargetRunIdForPersistence?: (
    targetRunId: string,
    nativeInputIdentity?: NativeSteerInputIdentity,
  ) => Promise<void>;
  getPersistedMessage?: () => PersistedUserTurnMessage | undefined;
  captureModelPromptProjection?: (
    text: string,
    assertCurrent: () => void,
  ) => Promise<PersistedUserTurnMessage>;
  prepareModelPromptProjection?: (
    text: string,
    assertCurrent: () => void,
  ) => Promise<PreparedModelPromptProjection | undefined>;
  getAdmissionReceipt: () => UserTurnTranscriptAdmissionReceipt | undefined;
  setAdmissionHandler?: (
    handler: (admission: UserTurnTranscriptAdmissionReceipt) => void | Promise<void>,
  ) => void;
  markSentToProvider?: (assertCurrent?: () => void) => void;
  markRuntimePersistencePending: (pending: Promise<void>) => void;
  markRuntimePersisted: (
    message?: PersistedUserTurnMessage,
    anchor?: TranscriptEntryAnchor | UserTurnTranscriptAdmissionReceipt,
    persistence?: { appended: boolean; committed?: UserTurnCommittedEntry },
  ) => void;
  markBlocked: () => void;
  hasPersisted: () => boolean;
  isBlocked: () => boolean;
  hasRuntimePersistencePending: () => boolean;
  waitForRuntimePersistence: () => Promise<void>;
  persistApproved: (
    params?: UserTurnPersistenceOptions & {
      expectedSessionId?: string;
      expectedSessionState?: SessionTranscriptTurnExpectedState;
      beforeFreshMessageCommit?: SessionSourceAssertion;
      retryIfUnpersisted?: boolean;
    },
  ) => Promise<UserTurnTranscriptPersistResult | undefined>;
  persistHandledReply?: () => Promise<UserTurnTranscriptPersistResult | undefined>;
  persistBlocked: (
    message: PersistedUserTurnMessage,
    params?: UserTurnPersistenceOptions,
  ) => Promise<UserTurnTranscriptPersistResult | undefined>;
  persistFallback: (
    params?: UserTurnPersistenceOptions,
  ) => Promise<UserTurnTranscriptPersistResult | undefined>;
};
