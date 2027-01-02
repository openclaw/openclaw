import type { ChatSteerResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type {
  AdmittedRunOperatorAuthority,
  OperationalRunInstanceRef,
} from "../agents/admitted-run-context.js";
import type { ProgressPost } from "../agents/embedded-agent-helpers/messaging-dedupe.js";
import type { MessagingToolSend } from "../agents/embedded-agent-messaging.types.js";
import type { ReplyCompletion, ReplyExpectation } from "../agents/reply-completion.types.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { ReplyMessageInjectionOutcome } from "../auto-reply/reply/message-injection-authority.js";
import type { FollowupQueueDisposition } from "../auto-reply/reply/queue-policy.js";
import type { FollowupRunPayload } from "../auto-reply/reply/queue/followup-run-payload.types.js";
import type { QueueSettings } from "../auto-reply/reply/queue/queue-settings.types.js";
import type { ReplyFollowupAdmissionBarrierTimeoutPolicy } from "../auto-reply/reply/reply-dispatcher.types.js";
import type { ReplyOperationStaleReason } from "../auto-reply/reply/reply-run-finalization-lease.js";
import type { AcquireSourceReplySendSlot } from "../auto-reply/source-reply-delivery-mode.types.js";
import type { SessionEntryTargetPatchScope } from "../config/sessions/session-accessor.types.js";
import type { SessionActor } from "../config/sessions/session-actor-contract.js";
import type { SessionAdmissionDatabaseClaim } from "../config/sessions/session-admission-claim.types.js";
import type { SessionAdmissionTransition } from "../config/sessions/session-admission-transition.types.js";
import type { SessionEntryCohortReader } from "../config/sessions/session-entry-read-runtime.types.js";
import type { AgentRunDelegatedAuthority } from "../infra/agent-run-authority.types.js";
import type { DiagnosticEmbeddedRunOwner } from "../infra/diagnostic-model-request-provenance.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { Deferred, createDeferredCore } from "../shared/deferred.js";
import type { OpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type {
  ReplyOperationState,
  ReplyOperationActivePhase,
  ReplyOperationResult as ControllerReplyOperationResult,
} from "./reply-operation-state.js";
import type { AgentWorkAdmissionIdentity } from "./session-agent-work-admission.js";
import type {
  ReplyBackendQueueMessageOptions,
  ReplyMessageInjectionResolution,
  ReplyToolAuthorityRoute,
  ReplyToolAuthorityOverlay,
  ReplyToolAuthorityRequester,
  ReplyToolAuthoritySnapshot,
  ReplyTurnParticipants,
  ReplyBackendQueueMessageResult,
  ReplyBackendMessageInjection,
  ReplyToolAuthorityPreparation,
  ReplyBackendMessageInjectionV2,
  ReplyBackendHandle,
  ReplyTurnParticipantInput,
  ReplySteerNowResult,
} from "./session-controller.backend-contracts.js";
import type { LifecycleDiagnosticOperation } from "./session-controller.lifecycle-diagnostics.js";
import type { SessionTarget } from "./session-controller.target.js";
import type {
  SessionControllerWatchdogAttempt,
  SessionControllerWatchdog,
} from "./session-controller.watchdog.js";
import type { SessionForkContextSnapshot } from "./session-fork-context.types.js";
import type { UserTurnTranscriptRecorder } from "./user-turn-transcript.types.js";

export type { ReplyMessageInjectionOutcome } from "../auto-reply/reply/message-injection-authority.js";

export type {
  ReplyBackendCancelReason,
  ReplyMessageInjectionResolution,
  ReplyMessageInjectionRejectionReason,
  ReplyBackendQueueMessageMismatch,
  ReplyBackendQueueMessageOptions,
  ReplyMessageInjectionOptions,
  ReplyToolAuthorityRoute,
  ReplyToolAuthorityOverlay,
  ReplyToolAuthorityRequester,
  ReplyToolAuthoritySnapshot,
  ReplyTurnParticipant,
  ReplyTurnParticipants,
  ReplyBackendQueueMessageResult,
  ReplyBackendMessageInjection,
  ReplyToolAuthorityPreparation,
  ReplyBackendMessageInjectionV2,
  ReplyBackendHandle,
} from "./session-controller.backend-contracts.js";

export type ReplyOperationPhase = ReplyOperationActivePhase | "completed" | "failed" | "aborted";
type ReplyOperationResult = Exclude<ControllerReplyOperationResult, { kind: "yielded" }>;

export type ReplyTurnKind = "visible" | "queued_followup";

type ReplyMessageInjectionOwner = {
  readonly ownerSettlement: Promise<void>;
  readonly backendIdentity: object;
  readonly toolAuthorityFingerprint?: string;
  readonly requesterPrincipalKey?: string;
  readonly admissionIdentity: object;
  acceptParticipant?(participant: ReplyTurnParticipantInput): void;
  projectToolAuthorityFingerprint(overlay: ReplyToolAuthorityOverlay): string | undefined;
  projectToolAuthorityFingerprintAsync: (
    overlay: ReplyToolAuthorityOverlay,
  ) => Promise<string | undefined>;
  projectRequesterToolAuthorityFingerprint(
    requester: ReplyToolAuthorityRequester,
  ): string | undefined;
  projectRequesterToolAuthorityFingerprintAsync(
    requester: ReplyToolAuthorityRequester,
  ): Promise<string | undefined>;
  resolve(params: {
    requesterToolAuthority?: ReplyToolAuthorityRequester;
    preparation?: ReplyToolAuthorityPreparation;
    options?: ReplyBackendQueueMessageOptions;
    personalToolParticipant?: ReplyTurnParticipantInput;
    inboundAudio?: boolean;
    fromChatWindow?: true;
    allowPendingUserInputAnswer?: false;
    assertCurrent?: () => void;
  }): ReplyMessageInjectionResolution;
  recordAccepted(options?: { inboundAudio?: boolean }): void;
  recordUserInput(recorder: UserTurnTranscriptRecorder): void;
  acceptUserReply(expectation: "required" | "result-required"): void;
  abort(): boolean;
};

export const replyMessageInjectionTargetOwner = Symbol.for(
  "openclaw.sessionController.messageInjectionTargetOwner",
);
export type ReplyMessageInjectionTarget = {
  readonly [replyMessageInjectionTargetOwner]: ReplyMessageInjectionOwner;
  readonly runId?: string;
  readonly sourceTurnId?: string;
};

export const replyRunInterruptTargetOperation = Symbol.for(
  "openclaw.sessionController.interruptTargetOperation",
);
export type ReplyRunInterruptTarget = {
  readonly [replyRunInterruptTargetOperation]: ReplyOperation;
};

export type ReplyMessageInjectionAttempt = {
  targetRunId: string | undefined;
  acceptance: Promise<boolean>;
  outcome: Promise<ReplyMessageInjectionOutcome>;
};

export type ReplyOperation = {
  readonly watchdog: SessionControllerWatchdog;
  readonly personalToolParticipants?: ReplyTurnParticipants;
  readonly key: string;
  readonly sessionId: string;
  readonly agentId?: string;
  readonly turnKind: ReplyTurnKind;
  readonly lifecycleGeneration?: string;
  readonly routeThreadId?: string | number;
  readonly originatingLeafEntryId?: string | null;
  readonly abortSignal: AbortSignal;
  readonly resetTriggered: boolean;
  readonly terminalRecovery: boolean;
  readonly acceptedSteeredInboundAudio: boolean;
  readonly sourceReplyDelivered: boolean;
  readonly toolAuthorityFingerprint?: string;
  readonly requesterPrincipalKey?: string;
  readonly questionAnswerPrincipalKey?: string | null;
  readonly requestedToolAuthorityRoute?: ReplyToolAuthorityRoute;
  readonly automaticFallbackRoute?: ReplyToolAuthorityRoute;
  readonly toolAuthorityRoute?: ReplyToolAuthorityRoute;
  readonly phase: ReplyOperationPhase;
  readonly result: ReplyOperationResult | null;
  readonly admissionRetired: boolean;
  retireAdmissionAfterFencing(): Promise<boolean>;
  readonly abortFrozen: boolean;
  registerExecutionCleanup(cleanup: () => Promise<void>): () => void;
  retainExecution(): () => void;
  tryRetainExecution(): (() => void) | undefined;
  registerTerminalProducerFence(fence: () => Promise<boolean>): () => void;
  readonly terminalProducerBlocked: boolean;
  readonly staleExpiryReason?: ReplyOperationStaleReason;
  recoveryClassification?: string;
  readonly startedAtMs: number;
  readonly lastActivityAtMs: number;
  hasOwnedSessionId(sessionId: string): boolean;
  captureOwnedSessionIds(): Set<string>;
  recordActivity(): void;
  setPhase(next: ReplyOperationActivePhase): void;
  readonly backendReadinessHeld: boolean;
  holdBackendReadiness(): () => void;
  markWaitingForDeferredMaintenance(): void;
  markDeferredMaintenanceWaitEnded(): void;
  markWaitingForGlobalLane(): void;
  markGlobalLaneWaitEnded(): void;
  markTerminalRecovery(): void;
  markSteeredInputAccepted(params: { inboundAudio: boolean }): void;
  acquireSourceReplySendSlot?: AcquireSourceReplySendSlot;
  markSourceReplyDelivered(): void;
  onSourceReplyDelivered(listener: () => void): () => void;
  /** @deprecated Use bindToolAuthoritySnapshotAsync. Removal is pending until published plugins have migrated. */
  bindToolAuthoritySnapshot(snapshot: ReplyToolAuthoritySnapshot): void;
  bindToolAuthoritySnapshotAsync(snapshot: ReplyToolAuthoritySnapshot): Promise<void>;
  setAutomaticFallbackRoute(route: ReplyToolAuthorityRoute | undefined): void;
  /** @deprecated Use projectToolAuthorityFingerprintAsync. Removal is pending until published plugins have migrated. */
  projectToolAuthorityFingerprint(overlay: ReplyToolAuthorityOverlay): string | undefined;
  projectToolAuthorityFingerprintAsync(
    this: void,
    overlay: ReplyToolAuthorityOverlay,
  ): Promise<string | undefined>;
  projectRequesterToolAuthorityFingerprint?(
    requester: ReplyToolAuthorityRequester,
  ): string | undefined;
  projectRequesterToolAuthorityFingerprintAsync?(
    this: void,
    requester: ReplyToolAuthorityRequester,
  ): Promise<string | undefined>;
  /** @deprecated Use bindToolAuthorityRouteAsync. Removal is pending until published plugins have migrated. */
  bindToolAuthorityRoute(route: ReplyToolAuthorityRoute): string;
  bindToolAuthorityRouteAsync(route: ReplyToolAuthorityRoute): Promise<string>;
  updateSessionId(nextSessionId: string): void;
  updateSessionKey(
    nextSessionKey: string,
    agentId?: string,
    mailboxClaim?: SessionControllerMailboxClaim,
  ): void;
  attachBackend(handle: ReplyBackendHandle): void;
  detachBackend(handle: ReplyBackendHandle): void;
  freezeAbort(): void;
  retainFailureUntilComplete(): void;
  yield(): boolean;
  readonly ownerSettlement: Promise<void>;
  complete(): void;
  completeThen(afterClear: () => void): void;
  completeWithAfterClearBarrier(
    barrier: PromiseLike<unknown>,
    timeout?: number | ReplyFollowupAdmissionBarrierTimeoutPolicy,
  ): void;
  fail(
    code: Exclude<Extract<ReplyOperationResult, { kind: "failed" }>["code"], "aborted_by_user">,
    cause?: unknown,
  ): void;
  abort(reason: unknown): boolean;
  abortByUser(): boolean;
  abortForRestart(): boolean;
  abortForStall(): boolean;
  supersede(beforeSupersede?: () => void): boolean;
};

export const REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS = 15_000;

export class AmbiguousSessionControllerError extends Error {
  readonly #workSessionKeys: string[];

  constructor(matches: readonly SessionControllerEntry[]) {
    super(
      "OpenClaw found conflicting session records and couldn’t tell which session to use. Try again in a moment.",
    );
    this.#workSessionKeys = matches.flatMap(({ lifecycle }) =>
      Array.from(lifecycle?.effects ?? [], (effect) => effect.ref.target.sessionKey),
    );
  }

  hasWorkFor(sessionKey: string): boolean {
    return this.#workSessionKeys.includes(sessionKey);
  }
}

export class ReplyRunAlreadyActiveError extends Error {
  constructor(sessionKey: string) {
    super(`Reply run already active for ${sessionKey}`);
    this.name = "ReplyRunAlreadyActiveError";
  }
}

export class ReplyRunLifecycleAdmissionBlockedError extends Error {
  constructor(
    sessionKey: string,
    readonly databaseIncarnation?: string,
  ) {
    super(`Session "${sessionKey}" changed during turn admission. Retry.`);
    this.name = "ReplyRunLifecycleAdmissionBlockedError";
  }
}

export class ReplyRunFollowupAdmissionBlockedError extends Error {
  constructor(sessionKey: string) {
    super(`Reply follow-up admission is blocked for ${sessionKey}`);
    this.name = "ReplyRunFollowupAdmissionBlockedError";
  }
}

export class ReplyRunSuccessorAdmissionBlockedError extends Error {
  constructor(sessionKey: string) {
    super(`Reply successor admission is blocked for ${sessionKey}`);
    this.name = "ReplyRunSuccessorAdmissionBlockedError";
  }
}

export const sessionControllerOperationState = Symbol.for(
  "openclaw.sessionController.operationState",
);
export type SessionControllerTurnKind = ReplyTurnKind | "direct";

export type SessionControllerOperation = ReplyOperation & {
  readonly [sessionControllerOperationState]: {
    readonly phase: ReplyOperationState["phase"];
    readonly turnKind: SessionControllerTurnKind;
    retireAdmissionAfterFencing(isCurrent: () => boolean): Promise<boolean>;
    forceCleanup(isCurrent: () => boolean, cleanup?: () => Promise<void>): Promise<boolean>;
    registerTerminalProducerFence(
      fence: (isCurrent: () => boolean, options?: { persistTerminal?: true }) => Promise<boolean>,
    ): () => void;
    bindAttemptToolAuthoritySnapshot(snapshot: ReplyToolAuthoritySnapshot): Promise<() => void>;
  };
};

export type LiveSessionControllerOperation = SessionControllerOperation & {
  readonly [sessionControllerOperationState]: {
    readonly sourceReplyProgress: ProgressPost[];
    defersImplicitReset(sessionId: string): boolean;
  };
};

export function operationDefersImplicitReset(
  operation: Partial<LiveSessionControllerOperation>,
  sessionId: string,
): boolean {
  return operation[sessionControllerOperationState]?.defersImplicitReset(sessionId) ?? false;
}

export function readSourceReplyProgress(operation?: Partial<LiveSessionControllerOperation>) {
  return operation?.[sessionControllerOperationState]?.sourceReplyProgress;
}

export type ReplyRunWaiter = {
  finish: (ended: boolean) => void;
  timer?: NodeJS.Timeout;
};

export type ReplyRunAdmissionSource = {
  sessionId: string;
  sessionIds: Set<string>;
  operation: ReplyOperation;
  databaseIdentity?: OpenClawAgentDatabaseIdentity;
};

export type ReplyRunCompletionObservation = {
  changed: boolean;
  sources: Map<OpenClawAgentDatabaseIdentity | undefined, ReplyRunAdmissionSource>;
};

export type ReplyRunAdmissionBarrier = {
  settled: Promise<void>;
  subscribeSettled: (listener: () => void) => () => void;
  source: ReplyRunAdmissionSource;
  sources: Map<OpenClawAgentDatabaseIdentity | undefined, ReplyRunAdmissionSource>;
};

export type ReplyOperationAdmission = {
  lease?: SessionEffectRef;
  readonly databaseIdentity?: OpenClawAgentDatabaseIdentity;
  databaseClaim?: SessionAdmissionDatabaseClaim;
  reader?: SessionEntryCohortReader;
  resolveReader?: () => SessionEntryCohortReader | undefined;
  sessionTarget?: SessionEntryTargetPatchScope;
  resolveSessionTarget?: () => SessionEntryTargetPatchScope | undefined;
  sessionActor?: SessionActor;
  acquireSessionActor?: () => Promise<SessionActor | undefined>;
  afterTransition?: (transition: SessionAdmissionTransition) => Promise<void>;
};

type SessionControllerRunAttachment = {
  readonly operation: ReplyOperation;
  backend?: { readonly handle: ReplyBackendHandle };
  projectSessionActive?: boolean;
};

export type SessionControllerEntry = {
  readonly id: string;
  readonly key: string;
  target?: SessionTarget;
  aliases: Set<string>;
  logicalAliases: Set<string>;
  mailbox?: SessionControllerMailbox;
  lifecycle?: SessionControllerLifecycle;
  active?: SessionControllerOperation;
  attachment?: SessionControllerRunAttachment | EmbeddedRunAttachment;
  sourceTurnId?: string;
  waiters: Set<ReplyRunWaiter>;
  followupBarrier?: ReplyRunAdmissionBarrier;
  successorBarrier?: ReplyRunAdmissionBarrier;
  observations: Set<ReplyRunCompletionObservation>;
};

export type ReplyOperationAfterClear = {
  callbacks: Set<(sessionId: string) => void>;
  barrier?: ReplyRunAdmissionBarrier;
};
export type ReplyOperationSuccessorBarrierGroup = {
  registrationKey: string;
  sources: Map<string, ReplyRunAdmissionSource>;
};

export type SessionEffectInterrupt = (reason?: Error) => { runId: string } | void;
export type SessionWorkRun = Readonly<{
  runId: string;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  controlUiVisible?: boolean;
}>;
export type SessionEffectRef = {
  readonly target: SessionTarget;
  readonly operation?: ReplyOperation;
  createHandoff(): string;
  isActive(): boolean;
  release: () => void;
  readonly released: Promise<void>;
  run: <T>(run: () => Promise<T>) => Promise<T>;
};
type SessionEffectProducer =
  | "agent-command"
  | "agent-rpc"
  | "agent-session-maintenance"
  | "chat-inject"
  | "chat-send"
  | "cron-session"
  | "embedded-session-bootstrap"
  | "plugin-agent"
  | "reply-turn"
  | "session-create"
  | "session-delivery-queue"
  | "session-tool"
  | "talk-consult"
  | "terminal-open"
  | "worker-placement";
export type SessionEffectAwait =
  | "reply-actor-release"
  | "reply-database-release"
  | "reply-session-handoff"
  | "chat-terminal-persistence";

export type Effect = {
  producer?: SessionEffectProducer;
  inspectCallbacks: () => { activeCallbacks: number; releaseRequested: boolean };
  inspectAwaitedOperation?: () => SessionEffectAwait | undefined;
  admissionTransitions?: Map<
    object,
    (transition: SessionAdmissionTransition, isActive: SessionEffectRef["isActive"]) => void
  >;
  diagnostic?: LifecycleDiagnosticOperation;
  sourceInput?: SessionControllerInput;
  agent?: AgentWorkAdmissionIdentity;
  run?: SessionWorkRun;
  owner?: symbol;
  isSettling?: () => boolean;
  getAbortReason?: () => unknown;
  ref: SessionEffectRef;
  entry: SessionControllerEntry;
  phase: "queued" | "validating" | "writer" | "acquired" | "released";
  generation: string;
  interrupt?: SessionEffectInterrupt;
  interrupted?: Error;
  cancel: AbortController;
  handoffs: Set<string>;
  validated: Deferred;
};
export type SessionMutationKind =
  | "reset"
  | "delete"
  | "compaction"
  | "read-marker"
  | "background-result";

export type Mutation = {
  diagnostic?: LifecycleDiagnosticOperation;
  entries: SessionControllerEntry[];
  targets: SessionTarget[];
  kind?: SessionMutationKind;
  phase: "queued" | "active" | "released";
  pendingInputBarrier?: Deferred;
  operations: Set<ReplyOperation>;
  ready: Deferred;
};
export type OwnerContext = {
  sourceInput?: SessionControllerInput;
  claim?: SessionControllerMailboxClaim;
  operation?: ReplyOperation;
  effects: ReadonlySet<Effect>;
  mutations: ReadonlySet<Mutation>;
};
export type SessionControllerLifecycle = {
  targets: Map<SessionTarget, number>;
  operations: Set<ReplyOperation>;
  effects: Set<Effect>;
  mutations: Mutation[];
  closures: Set<{ reason: Error }>;
  changed: Deferred;
  readonly blocksTurnAdmission: boolean;
};

export type SessionControllerSourceCustody = {
  enqueued?: boolean;
  adopted?: boolean;
  adopting?: Promise<void>;
  abandonment?: { completion?: Promise<void>; failure?: { error: unknown } };
  work?: Set<Promise<unknown>>;
  settling?: Promise<void>;
  completed?: boolean;
  cancellationRetired?: boolean;
  stopHeartbeat?: () => void;
  releaseAuthority?: () => void;
  releaseCallbacks?: () => void;
  failure?: unknown;
  retryFailure?: unknown;
  accessCheckRetries?: number;
  disposeSource?: () => void;
  rpcAdopted?: boolean;
  rpcAccepted?: boolean;
};

export type SessionControllerInput = {
  readonly [inputCancellation]: AbortController;
  readonly diagnosticTrace?: DiagnosticTraceContext;
  readonly abortSignal: AbortSignal;
  readonly instance: Readonly<{ id: string }>;
  sequence: number;
  readonly sourceTurnId?: string;
  protocolRunId?: string;
  onTranscriptCommitted?: (runId: string) => void | Promise<void>;
  policy: Readonly<QueueSettings>;
  mailbox: SessionControllerMailbox;
  readonly custody: SessionControllerSourceCustody;
  readonly settlement: ReturnType<typeof createDeferredCore<void>>;
  /** A steering source can retire before the turn that consumed its attachments. */
  consumingTurnSettlement?: Promise<void>;
  sourceSessionId?: string;
  target?: SessionTarget;
  source?: FollowupRun;
  sourceAdapter?: SessionControllerSourceAdapter;
  /** A person wrote this input, so it runs before waiting results and automation. */
  fromPerson?: boolean;
  /** Also true for a person's /followup, which keeps its place in the queue. */
  writtenByPerson?: boolean;
  sentByChat?: boolean;
  /** The chat still waits for a result of its own, so its last message has not come yet. */
  chatAwaitsResult?: () => boolean;
  /** Stop held it back until someone resumes the queue. */
  paused?: boolean;
  /** Its turn was already put back once before it started. */
  putBack?: boolean;
  readonly continuationCaller?: Readonly<{
    deliveryRoute?: DeliveryContext;
    run<T>(run: () => Promise<T>): Promise<T>;
  }>;
  phase: "preparing" | "waiting" | "injecting" | "claimed" | "replying" | "consumed";
  readonly injectionOrder: {
    readonly resolved: boolean;
    settled: Promise<boolean>;
    settle(consumed: boolean): void;
    /** Later inputs may go: this one is in the runtime's own input queue, or settled. */
    submitted: Promise<void>;
    submit(): void;
  };
  injectionAttempted?: true;
  injectionWithdrawn?: true;
  injection?: {
    predecessor: Promise<boolean>;
    settled: Promise<boolean>;
    settle(accepted: boolean): void;
    readonly withdrawal: AbortController;
    admitted?: boolean;
    submitted?: boolean;
    accepted?: boolean;
  };
  steerOutcome?: Extract<ChatSteerResult, { status: "queued" }>;
  /** Queued behind an operation whose cleanup is exhausted; shown on its pending input. */
  queuedBehindStuckRun?: true;
  scheduledAtAdmission?: true;
  progressCardRefresh?: true;
  steer?: {
    timing?: ReplyBackendQueueMessageOptions["steeringTiming"];
    requestedAtSequence?: number;
    allowPendingUserInputAnswer?: false;
    waitsForAutomation?: () => boolean;
    retry: (
      target: ReplyMessageInjectionTarget,
      assertCurrent: () => void,
    ) => Promise<
      | ReplyMessageInjectionAttempt
      | { status: "rejected"; reason: Extract<ChatSteerResult, { status: "queued" }>["reason"] }
      | undefined
    >;
    result?: Promise<ChatSteerResult>;
  };
  steerNow?: {
    target: ReplyMessageInjectionTarget;
    queueIdentity: string;
    result?: ReplySteerNowResult | Promise<ReplySteerNowResult>;
    retry?: (assertCurrent: () => void) => Promise<ReplyMessageInjectionAttempt | undefined>;
  };
  claim?: SessionControllerMailboxClaim;
  ready?: (claim: SessionControllerMailboxClaim) => void;
  reject?: (error: unknown) => void;
  task?: (claim: SessionControllerMailboxClaim) => void;
  taskTurnKind?: SessionControllerTurnKind;
  resolvingControl?: "concurrent" | "serialized" | false;
  mutation?: Mutation;
  withdrawalHolds: number;
  retirementRequested?: boolean;
  cancelling?: boolean;
  retirementPending?: boolean;
  payload: "unbound" | "ready" | "summary";
};

export function isWaitingForegroundDirectTurn(input: SessionControllerInput): boolean {
  return (
    input.taskTurnKind === "direct" &&
    input.phase === "waiting" &&
    input.task !== undefined &&
    !input.claim &&
    !input.retirementRequested &&
    !input.abortSignal.aborted &&
    input.sourceAdapter?.projectSessionActive !== false
  );
}

export function waitsForChatResult(input: SessionControllerInput): boolean {
  return (
    input.paused === true ||
    ((input.policy.mode === "followup" || input.policy.mode === "collect") &&
      input.steer?.requestedAtSequence === undefined &&
      input.chatAwaitsResult?.() === true)
  );
}

/** A held message lets others pass, the awaited result above all. */
export function holdsSessionControllerTurnOrder(input: SessionControllerInput): boolean {
  return (
    !(
      input.phase === "waiting" &&
      (input.paused || (input.custody.enqueued && waitsForChatResult(input)))
    ) &&
    (input.phase !== "replying" || input.retirementRequested === true) &&
    !input.claim?.operation?.admissionRetired
  );
}

export type SessionControllerMailboxClaim = {
  readonly mailbox: SessionControllerMailbox;
  inputs: readonly SessionControllerInput[];
  sources: readonly FollowupRun[];
  readonly custody: SessionControllerSourceCustody;
  readonly summary: boolean;
  readonly settlement: ReturnType<typeof createDeferredCore<void>>;
  readonly abortController: AbortController;
  operation?: ReplyOperation;
  released: boolean;
  releaseRequested?: boolean;
  pendingReplyTakeovers?: Set<(event: ReplyTakeover) => void>;
  retryBeforeExecution?: boolean;
  failedBeforeExecution?: true;
  /** The mailbox's `personStreak` before this claim, restored when its turn is first put back. */
  personStreakBefore?: number;
};

export function isProgressCardRefreshOnlyClaim(
  claim: SessionControllerMailboxClaim | undefined,
): boolean {
  return (
    claim !== undefined &&
    claim.inputs.length > 0 &&
    claim.inputs.every((input) => input.progressCardRefresh === true)
  );
}

export type ReplyTakeover =
  | { replaced: SessionControllerInput; replacement: SessionControllerInput }
  | readonly SessionControllerInput[]
  | undefined;

export type SessionControllerMailbox = {
  readonly key: string;
  readonly owner: SessionControllerEntry;
  clearing?: boolean;
  nextSequence: number;
  replyTakeovers?: Set<(event: ReplyTakeover) => void>;
  entries: SessionControllerInput[];
  claim?: SessionControllerMailboxClaim;
  priority?: SessionControllerInput;
  /** People's inputs run in a row while something else waited. */
  personStreak: number;
  preparing?: boolean;
  /** A wake is already due if the pending restart is called off. */
  restartWait?: boolean;
  /** Why the last selection pass selected nothing and the input it refused, for wait diagnostics only. */
  selectionRefusal?: { reason: string; input: SessionControllerInput };
  wake(): void;
  dispatch?: (claim: SessionControllerMailboxClaim) => Promise<void>;
  dispatchEnabled?: boolean;
  stalled?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  abortController: AbortController;
  readonly items: FollowupRun[];
  readonly draining: boolean;
  readonly inFlight: ReadonlySet<FollowupRun>;
  lastEnqueuedAt: number;
  mode: QueueSettings["mode"];
  debounceMs: number;
  cap: number;
  dropPolicy: "old" | "new" | "summarize";
  droppedCount: number;
  summarySources: FollowupRun[];
  lastRun?: FollowupRun["run"];
  recentSources: Map<
    string,
    { inputInstance: SessionControllerInput["instance"]; expires: number }
  >;
};

export type SessionControllerSourceAdapter = {
  admittedOperatorAuthority?: AdmittedRunOperatorAuthority;
  /** Sender ceiling of the admitted run, kept for restart recovery. */
  permissionCeiling?: SessionPermissionMode;
  toolsAllow?: string[];
  initiatingPersonalOperator?: AdmittedRunOperatorAuthority;
  readonly scope?: string;
  readonly authority?: { assertCurrent?(): void; signal?: AbortSignal };
  readonly signal?: AbortSignal;
  readonly requester?: Readonly<{ deviceId?: string; connectionId?: string; clientId?: string }>;
  readonly preparation?: Readonly<{
    agentId?: string;
    replayTarget?: Readonly<{ agentId: string; sessionKey: string; sessionId: string }>;
  }>;
  stopQueuedInput?: (assertCurrent: () => void) => Promise<boolean>;
  readonly controlUiVisible?: boolean;
  readonly projectSessionActive?: boolean;
  readonly optionalMaintenance?: true;
  readonly turnKind?: "main" | "btw";
  cancel?(reason?: unknown): void;
  cancellationAcknowledgment?(): Promise<void>;
  onSettled?(): void | Promise<void>;
};

export type SessionControllerSourceInjection = {
  admit(): Promise<boolean>;
  submitted(): void;
  accepted(accepted: boolean, steerNow?: SessionControllerInput["steerNow"]): void;
  finish(consumed: boolean): void;
};

export type SessionControllerWithdrawalHold = (() => void) & {
  release(wake?: boolean): void;
  commit(reason?: unknown): boolean;
  cancel(assertCurrent: () => void, reason?: unknown): boolean;
};

export const inputCancellation = Symbol.for("openclaw.sessionControllerInputCancellation");

export type FollowupRun = FollowupRunPayload & {
  /** @internal Host-only fallback eligibility; false preserves a caller without a profile grant. */
  sessionPrincipalTurn?: boolean;
  run: FollowupRunPayload["run"] & {
    onOperationAdmitted?: (operation: ReplyOperation) => void;
  };
  /** @internal Exact controller reservation; scheduling and cancellation live on it. */
  controllerInput?: SessionControllerInput;
  /** @internal Exact selected mailbox sources shared by a queued collect batch. */
  controllerClaim?: SessionControllerMailboxClaim;
  /** @internal Source execution receipts retained across queued collect batches. */
  replyOperationRunStates?: ReplyOperationRunState[];
};

type ReplyOperationAdmissionSnapshot =
  | { status: "owned" }
  | {
      status: "accepted";
      mode: "steer" | "followup";
      reason?:
        | "requester-mismatch"
        | "steering-unavailable"
        | "explicit-followup"
        | "collaborative-steering-disabled";
    }
  | {
      status: "skipped";
      reason:
        | "active-run"
        | "aborted"
        | "lifecycle-invalidated"
        | "queue-cap"
        | "collaborative-steering-disabled"
        | "question-response-indeterminate"
        | "question-response-refused"
        | "question-response-rejected";
    };

export type ReplyPreRunRejectionCode =
  | "model-scope-conflict"
  | "model-scope-not-authorized"
  | "model-selection-locked"
  | "model-runtime-invalid"
  | "model-selection-rejected"
  | "model-selection-conflict"
  | "session-directive-rejected";

export type ReplyOperationRunState = {
  replyCompletion?: ReplyCompletion;
  sessionEventDelivery?: false;
  admission?: ReplyOperationAdmissionSnapshot;
  settleCollaborativeSteeringRefusal?: () => Promise<string>;
  collaborativeSteeringRefusalNotice?: string;
  followupQueueDisposition?: FollowupQueueDisposition;
  /** Queued behind an operation the watchdog stopped, with no forced cleanup left to retire it. */
  queuedBehindStuckRun?: true;
  questionInputHandled?: true;
  messageInjectionAborted?: true;
  agentTurnOwner?: ReplyOperation;
  messagingToolSentTargets?: MessagingToolSend[];
  backgroundWorkStarted?: boolean;
  preRunRejection?: ReplyPreRunRejectionCode;
  continueStalledTurn?: (guidance?: string, owner?: ReplyOperation) => boolean;
};

export const embeddedRunCleanupAttachment = Symbol("openclaw.embeddedRunCleanupAttachment");

export type EmbeddedAgentQueueHandle = {
  kind?: "embedded";
  [embeddedRunCleanupAttachment]?: ActiveEmbeddedRunAttachment;
  runId?: string;
  readonly diagnosticOwner?: DiagnosticEmbeddedRunOwner;
  readonly closeDiagnostics?: () => void;
  startedAtMs?: number;
  toolAuthorityFingerprint?: string;
  permissionChangeOwner?: object;
  applyPermissionMode?: (
    mode: SessionPermissionMode | null,
    revokeApprovals: () => void,
  ) => Promise<boolean>;
  claimPendingUserInputAnswer?: ReplyBackendHandle["claimPendingUserInputAnswer"];
  cancelPendingUserInput?: (resolvedBy: string) => Promise<boolean>;
  queueMessage: (
    text: string,
    options?: EmbeddedAgentQueueMessageOptions,
  ) => Promise<void | EmbeddedAgentQueueMessageResult>;
  messageInjection?: ReplyBackendMessageInjection;
  messageInjectionV2?: ReplyBackendMessageInjectionV2;
  isStreaming: () => boolean;
  readSessionForkContext?: () => SessionForkContextSnapshot | undefined;
  isStopped?: () => boolean;
  isAborted?: () => boolean;
  ownsLiveness?: () => boolean;
  recoverStalledModelCall?: () => boolean;
  isAbortable?: () => boolean;
  isCompacting: () => boolean;
  supportsTranscriptCommitWait?: boolean;
  supportsQueueMessageImages?: boolean;
  supportsQueueMessageAudio?: boolean;
  readonly supportsCrossProfileSteering?: boolean;
  cancel?: (reason?: "user_abort" | "restart" | "superseded") => void;
  abort: (reason?: "restart") => void;
  sourceReplyDeliveryMode?: ReplyBackendHandle["sourceReplyDeliveryMode"];
  terminalReplyExpectation?: ReplyExpectation;
  supportsUserReplyPromotion?: boolean;
  taskSuggestionDeliveryMode?: ReplyBackendHandle["taskSuggestionDeliveryMode"];
};

export type EmbeddedAgentQueueMessageOptions = ReplyBackendQueueMessageOptions;

export type EmbeddedAgentQueueMessageResult = ReplyBackendQueueMessageResult;

export type EmbeddedRunToolAuthorityBinding = (registration: {
  sessionId: string;
  sessionKey?: string;
  sessionFile?: string;
  agentId?: string;
  handle: EmbeddedAgentQueueHandle;
}) => {
  source: "reply" | "attempt";
  detached?: true;
  operation?: ReplyOperation;
  sourceTurnId?: string;
  readonly requesterPrincipalKey?: string;
  acceptsRequesterOrigin: (origin: RequesterOrigin) => boolean;
  watchdogAttempt?: SessionControllerWatchdogAttempt;
  project: (overlay: ReplyToolAuthorityOverlay) => string | undefined;
  projectAsync: (overlay: ReplyToolAuthorityOverlay) => Promise<string | undefined>;
  projectRequester?: (requester: ReplyToolAuthorityRequester) => string | undefined;
  projectRequesterAsync?: (requester: ReplyToolAuthorityRequester) => Promise<string | undefined>;
  assertRegistrationActive: () => void;
  assertActive: () => void;
  personalToolParticipants?: ReplyTurnParticipants;
  readonly operatorAuthority?: AdmittedRunOperatorAuthority;
};

export type EmbeddedRunRegistration = {
  handle: EmbeddedAgentQueueHandle;
  lifecycleGeneration: string;
  settlement: ReturnType<typeof createDeferredCore<void>>;
  runCleanupSettlement?: Promise<void>;
  settled?: true;
  watchdogAttempt?: SessionControllerWatchdogAttempt;
  closeWatchdogWait?: () => void;
  projectSessionActive?: boolean;
  toolAuthority?: ReturnType<EmbeddedRunToolAuthorityBinding>;
  operationalRunInstance?: OperationalRunInstanceRef;
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  delegatedAuthority?: AgentRunDelegatedAuthority;
  humanInputWaits?: Set<() => boolean>;
  onHumanInputResolved?: () => void;
};

export type EmbeddedRunAttachment = EmbeddedRunRegistration & SessionControllerRunAttachment;

export type DetachedEmbeddedRunAttachment = EmbeddedRunRegistration & {
  operation?: undefined;
  backend?: undefined;
};

export type ActiveEmbeddedRunAttachment = EmbeddedRunAttachment | DetachedEmbeddedRunAttachment;

export const SESSION_CONTROLLER_DRAIN_TIMEOUT_MS = 15_000;
export type SessionStopChildrenResult = Readonly<{
  stopped: number;
  failed: number;
  execAborted?: boolean;
  continuationRetired?: true;
}>;

export type CapturedSessionControllerEffect = Readonly<{
  effect: Effect;
  run: SessionWorkRun | undefined;
  released: Promise<void>;
  interrupt(reason: Error): Readonly<{ interrupted: true; run?: SessionWorkRun }> | undefined;
}>;
