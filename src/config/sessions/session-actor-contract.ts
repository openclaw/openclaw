import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type { SessionActivitySummary } from "./activity-summary.js";
import type { ConversationPublication } from "./session-accessor.sqlite-conversation-publication.js";
import type { SessionActorTranscriptRow } from "./session-actor-bounded-history.js";
import type { SessionActorDeliveryEvidence } from "./session-actor-delivery-evidence.types.js";
import type {
  SessionActorAuthority,
  SessionActorAuthorityFacts,
  SessionActorTarget,
  SessionActorVersion,
  SessionActorLifetime,
  SessionActorHotState,
} from "./session-actor-state.types.js";
import type {
  SessionActorStorageAuthority,
  SessionActorStorageOutcome,
  SessionActorStorageReads,
  SessionActorStorageWrites,
} from "./session-actor-storage-contract.js";
import type { SessionEntryMetadataReceipt } from "./session-entry-metadata-receipt.js";
import type { SessionEntryBookkeepingReducer } from "./session-entry-patch-operation.js";
import type {
  InitialSessionEntryCommit,
  SessionMetadataOperations,
} from "./session-manager-write-contract.js";
import type { PendingFinalDeliverySettlementInput } from "./session-pending-final-settlement.js";
import type {
  PendingInputMutation,
  PendingInputMutationReceipt,
  PendingInputSnapshot,
} from "./session-pending-input-operations.types.js";
import type { SessionPendingInputWorkerReceipt } from "./session-pending-input.types.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import type { SessionTranscriptAccountingSeed } from "./session-transcript-accounting.types.js";
import type { SessionTranscriptAuthorityReceipt } from "./session-transcript-authority.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { SessionMessageRewriteCommitted } from "./session-transcript-mutation.types.js";
import type {
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";
import type { SessionTurnCommitted, SessionTurnPlan } from "./session-turn.types.js";
import type { AgentToolUsageAppend } from "./tool-usage.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type {
  SessionActorAuthority,
  SessionActorAuthorityFacts,
  SessionActorTarget,
  SessionActorVersion,
  SessionActorLifetime,
  SessionActorHotState,
  SessionActorSettlement,
} from "./session-actor-state.types.js";

export type { SessionActorDeliveryEvidence } from "./session-actor-delivery-evidence.types.js";

export type SessionActorReducer = SessionEntryBookkeepingReducer;

export type SessionActorCommandContext = {
  commandId: string;
  phaseId: string;
  expected?: SessionActorVersion;
  reducers?: readonly SessionActorReducer[];
};

export type SessionActorAppend = (
  | {
      kind: "metadata";
      input: SessionMetadataOperations["session.metadata.append"]["input"];
    }
  | {
      kind: "message";
      input: SessionMetadataOperations["session.transcript.appendMessage"]["input"];
    }
) & {
  initialization?: SessionMetadataOperations["session.metadata.initialize"]["input"];
  header?: SessionMetadataOperations["session.metadata.append"]["input"];
  modelPromptProjection?: { anchor: TranscriptEntryAnchor; text: string };
  toolUsage?: AgentToolUsageAppend;
};

export type SessionActorAppendCommitted = (
  | {
      kind: "metadata";
      value: SessionMetadataOperations["session.metadata.append"]["output"];
    }
  | {
      kind: "message";
      value: SessionMetadataOperations["session.transcript.appendMessage"]["output"];
    }
) & {
  initialEntry?: InitialSessionEntryCommit;
  toolUsageGeneration?: number;
  header?: SessionMetadataOperations["session.metadata.append"]["output"];
  modelPromptProjection?: {
    result: NonNullable<SessionMessageRewriteCommitted["result"]> & {
      message: PersistedUserTurnMessage;
    };
    before: SessionTranscriptContextVersion;
    after: SessionTranscriptContextVersion;
    rows: SessionActorTranscriptRow[];
  };
};

export type SessionActorPendingFinalDelivery = NonNullable<SessionEntry["pendingFinalDelivery"]> & {
  intentId: string;
  deliveries: NonNullable<NonNullable<SessionEntry["pendingFinalDelivery"]>["deliveries"]>;
};

type SessionActorInputTurn =
  | { turn: SessionTurnPlan; expectedState?: SessionTranscriptTurnExpectedState }
  | { turn?: never; expectedState: SessionTranscriptTurnExpectedState };

export type SessionActorPhaseInputs = {
  acceptInput: {
    lifecycle: SessionTranscriptTurnLifecyclePatch;
  } & SessionActorInputTurn &
    (
      | {
          pending: Extract<PendingInputMutation, { kind: "stage" }>;
          append?: SessionActorAppend;
        }
      | {
          pending?: never;
          turn: SessionTurnPlan;
          append?: never;
        }
    );
  adoptRun: {
    sessionId: string;
    lifecycle: SessionTranscriptTurnLifecyclePatch;
    runId?: string;
  } & SessionActorInputTurn;
  appendToolResult:
    | { turn: SessionTurnPlan; append?: never }
    | { append: SessionActorAppend; turn?: never };
  appendTranscriptEvent:
    | {
        sessionId: string;
        lifecycleRevision: string | null;
        writerRunId?: string;
        ownerSources?: SessionSourcePredicate[];
        eventJson: string;
        append?: never;
      }
    | { append: SessionActorAppend; eventJson?: never };
  completeTurn: (
    | { turn: SessionTurnPlan; bookkeeping?: never }
    | {
        turn?: never;
        bookkeeping: {
          sessionId: string;
          lifecycleRevision: string | null;
          writerRunId: string | undefined;
          expectedState: SessionTranscriptTurnExpectedState;
          lifecycle?: SessionTranscriptTurnLifecyclePatch;
        };
      }
  ) & {
    completion?: Extract<PendingInputMutation, { kind: "complete" }>;
    pendingFinalDelivery?: SessionActorPendingFinalDelivery;
    activitySummary?: SessionActivitySummary;
  };
  deliverySettled: {
    settlement: PendingFinalDeliverySettlementInput;
    evidence?: SessionActorDeliveryEvidence;
  };
  patch: { reducers: readonly SessionActorReducer[] };
};

export type SessionActorPhase = keyof SessionActorPhaseInputs;

export type SessionActorPhaseResults = {
  acceptInput: {
    inputId?: string;
    turn?: SessionTurnCommitted;
    append?: SessionActorAppendCommitted;
    adoption?: Pick<PendingInputSnapshot, "existing" | "previous" | "committed">;
    pendingInputReceipt?: PendingInputMutationReceipt;
  };
  adoptRun: SessionTurnCommitted | undefined;
  appendToolResult: SessionTurnCommitted | SessionActorAppendCommitted;
  appendTranscriptEvent:
    | { anchor?: TranscriptEntryAnchor; projectionNeedsReconcile?: boolean }
    | SessionActorAppendCommitted;
  completeTurn: SessionTurnCommitted | { kind: "bookkeeping" };
  deliverySettled: { state: PendingFinalDeliverySettlementInput["state"] | "stale" };
  patch: undefined;
};

export type SessionActorReducerOutcome = {
  index: number;
  kind: SessionActorReducer["kind"];
  changed: boolean;
  failure?: { name: string; message: string };
};

export type SessionActorReceipt = {
  kind: "session-actor-committed";
  commandId: string;
  phaseId: string;
  phase: SessionActorPhase;
  beforeVersion: SessionActorVersion;
  afterVersion: SessionActorVersion;
  transcript: {
    before: SessionTranscriptContextVersion;
    after: SessionTranscriptContextVersion;
    appendedMessages: SessionTurnCommitted["result"]["appendedMessages"];
    appendedEvents?: Array<{ rawSeq: number; event: unknown; serializedBytes: number }>;
    authorityReceipts?: readonly SessionTranscriptAuthorityReceipt[];
    append?: SessionActorAppendCommitted;
    projectionNeedsReconcile: boolean;
  };
  conversationPublication?: readonly ConversationPublication[];
  entryMetadata?: readonly SessionEntryMetadataReceipt[];
  pendingInputReceipt?: SessionPendingInputWorkerReceipt;
  pendingInputMutationReceipt?: PendingInputMutationReceipt;
  reducers: SessionActorReducerOutcome[];
  postimage: SessionActorHotState;
};

export type SessionActorOutcome<Value> =
  | {
      kind: "committed";
      value: Value;
      receipt: SessionActorReceipt;
      failure?: {
        name: string;
        message: string;
        origin?: "response";
      };
    }
  | {
      kind: "rolled-back";
      error: { name: string; message: string };
      reason?: "stale-state";
    }
  | {
      kind: "stale-version";
      expected: SessionActorVersion;
      postimage: SessionActorHotState;
      error: { name: string; message: string };
    }
  | {
      kind: "unknown";
      target: SessionActorTarget;
      commandId: string;
      error: { name: string; message: string; cause?: unknown };
    };

export type SessionActorCommitObserver<Value> = {
  preparedAppendMessage?: object;
  committed(outcome: Extract<SessionActorOutcome<Value>, { kind: "committed" }>): void;
};

type SessionActorWorkerHandoff = Pick<SessionActorHotState, "version" | "writeToken">;

export type SessionActorWorkerInput<Phase extends SessionActorPhase> = SessionActorCommandContext &
  SessionActorPhaseInputs[Phase] & {
    target: SessionActorTarget;
    entryReference?: string;
    handoff?: SessionActorWorkerHandoff;
    accountingSeed?: SessionTranscriptAccountingSeed;
    hotStateReference?: true;
    reusePreparedAppendMessage?: true;
  };

export type SessionActorOperations = {
  [Phase in SessionActorPhase as `session.actor.${Phase}`]: {
    input: SessionActorWorkerInput<Phase>;
    output:
      | Exclude<SessionActorOutcome<never>, { kind: "committed" }>
      | Pick<Extract<SessionActorOutcome<never>, { kind: "committed" }>, "kind" | "failure">;
  };
} & {
  "session.actor.read": {
    input: { target: SessionActorTarget; handoff?: SessionActorWorkerHandoff };
    output: SessionActorHotState;
  };
};

type SessionActorCommands = {
  [Phase in SessionActorPhase]: (
    input: SessionActorCommandContext & SessionActorPhaseInputs[Phase],
    authority: SessionActorAuthority,
    observer?: SessionActorCommitObserver<SessionActorPhaseResults[Phase]>,
  ) => Promise<SessionActorOutcome<SessionActorPhaseResults[Phase]>>;
};

type SessionActorStorageCommitObserver<Value> = {
  beforeCommit?(
    outcome: Extract<SessionActorStorageOutcome<Value>, { kind: "committed" }>,
  ): void | Promise<void>;
  settled?(outcome: SessionActorStorageOutcome<Value>): void | Promise<void>;
  committed?(outcome: Extract<SessionActorStorageOutcome<Value>, { kind: "committed" }>): void;
};

export type SessionActorStorage = {
  readCurrent<Key extends keyof SessionActorStorageReads>(
    query: { type: Key; input: SessionActorStorageReads[Key]["input"] },
    authority: SessionActorStorageAuthority,
  ): SessionActorStorageReads[Key]["output"];
  acquire(sessionKey: string, lifetime?: SessionActorLifetime): Promise<SessionActor>;

  read<Key extends keyof SessionActorStorageReads>(
    query: { type: Key; input: SessionActorStorageReads[Key]["input"] },
    authority: SessionActorStorageAuthority,
  ): Promise<SessionActorStorageReads[Key]["output"]>;
  mutate<Key extends keyof SessionActorStorageWrites>(
    command: { type: Key; input: SessionActorStorageWrites[Key]["input"] },
    authority: SessionActorStorageAuthority,
    observer?: SessionActorStorageCommitObserver<SessionActorStorageWrites[Key]["output"]>,
  ): Promise<SessionActorStorageOutcome<SessionActorStorageWrites[Key]["output"]>>;
};

export type SessionActor = SessionActorLifetime &
  SessionActorCommands & {
    readonly target: SessionActorTarget;
    readonly storage?: SessionActorStorage;
    snapshot(authority: SessionActorAuthority): SessionActorHotState | undefined;
    snapshotEntry(authority: SessionActorAuthority): SessionActorAuthorityFacts | undefined;
    read(authority: SessionActorAuthority): Promise<SessionActorHotState>;
    release(): Promise<void>;
    withPhase<T>(
      phaseId: string,
      authority: SessionActorAuthority,
      operation: (phase: {
        actor: SessionActor;
        patch(reducers: readonly SessionActorReducer[]): void;
      }) => Promise<T>,
    ): Promise<T>;
  };

export type SessionActorFactory = {
  acquire(target: SessionActorTarget, lifetime: SessionActorLifetime): Promise<SessionActor>;
};
