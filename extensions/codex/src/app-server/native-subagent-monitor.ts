import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  normalizeOptionalString,
  readStringField as readString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS } from "./attempt-client-cleanup.js";
import {
  CodexNativeSubagentAdmissionCustody,
  releaseCompletionCustody,
} from "./native-subagent-admission-custody.js";
import { CodexNativeSubagentAssignmentInventory } from "./native-subagent-assignment-inventory.js";
import {
  codexNativeSubagentRunId,
  normalizeIdentifier,
  readCodexNativeSubagentRunId,
  type NativeSubagentAssignment,
} from "./native-subagent-assignment.js";
import { collectNativeCancellationResult } from "./native-subagent-cancellation-result.js";
import {
  captureNativeCancellationChildren,
  captureNativeCancellationSelection,
} from "./native-subagent-cancellation-selection.js";
import { waitForNativeCancellationWork } from "./native-subagent-cancellation-wait.js";
import {
  CodexNativeSubagentCloseOwner,
  isCodexNativeSubagentCloseNotification,
} from "./native-subagent-close-owner.js";
import { CodexNativeSubagentCompletionDelivery } from "./native-subagent-completion-delivery.js";
import {
  buildCodexNativeSubagentAgentPathKey as buildParentAgentPathKey,
  observeCodexNativeSubagentDeliveryReceipts,
  registerCodexNativeSubagentReceiptAlias,
  type CodexNativeSubagentDeliveryReceipts,
  type SavedReceiptAssignment,
} from "./native-subagent-delivery-receipts.js";
import {
  CodexNativeSubagentHistoryRecovery,
  type HistoryCompletion,
  awaitsTurnDetails,
  hasTurnFallback,
  readNativeTurnEnd,
  readTurnCompletion,
  readTurnFailure,
  retainTurnCompletion,
  systemErrorFallbackCompletion,
} from "./native-subagent-history-recovery.js";
import {
  prepareNativeModelToolInput,
  drainNativeChildModelAdmissions,
  RetiredNativeChildPaths,
} from "./native-subagent-model-input.js";
import {
  currentNativeModelExecution,
  resolveNativeModelThreadId,
  resolveNativeModelParentOwner,
} from "./native-subagent-model-lookup.js";
import {
  associateNativeChildInteraction,
  captureNativeModelSource,
  closeNativeModelChild,
  notifyNativeModelSourceChange,
  notifyNativeModelSourceWaiters,
  releaseNativeModelExecution,
  resolveNativeModelCompletion,
  releaseNativeDirectChild,
  releaseNativeParentModelSources,
  releasePendingNativeModelInputs,
} from "./native-subagent-model-source.js";
import {
  createCodexNativeSubagentMonitorRuntime,
  defaultNativeSubagentMonitorRuntime,
} from "./native-subagent-monitor-runtime.js";
import type {
  ChildState,
  KnownChild,
  MonitorOptions,
  NativeDescendantCancellation,
  NativeDescendantCancellationResult,
  NativeSubagentsReadRequest,
  NativeModelToolInputRequest,
  NativeModelSourceCapture,
  NativeModelSourceRequest,
  NativeSubagentMonitorClient,
  NativeSubagentMonitorRuntime,
  NativeTurnObservation,
  ParentOwner,
  ParentRegistrationHandle,
  ParentState,
  RecoveredCompletion,
  ThreadRecovery,
} from "./native-subagent-monitor-types.js";
import { createCodexNativeSubagentNotificationRouter } from "./native-subagent-notification-routing.js";
import {
  NATIVE_SUBAGENT_NOTIFICATION_METHODS,
  readCodexNativeSubagentNotification,
  isNoFinalCompletion,
  type CodexNativeSubagentCompletion,
  type CodexNativeSubagentNotification,
} from "./native-subagent-notification.js";
import {
  nativeParentCompletionOwner,
  readNativeSubagentObservations,
  listNativePendingChildren,
  listNativeRequesterParents,
  observeNativeParentTurn,
  isCapturedNativeReceiptCurrent,
  registerNativeSubagentParent,
  type NativeParentRegistration,
} from "./native-subagent-parent-owner.js";
import {
  matchesNativeAssignmentLifecycle,
  type CodexNativeSubagentPendingAssignment,
} from "./native-subagent-pending-assignments.js";
import {
  CodexNativeSubagentRecoveryCoordinator,
  logRecoveryFailure,
} from "./native-subagent-recovery-coordinator.js";
import { readCodexNativeSampledFinalAnswers } from "./native-subagent-sampled-receipt.js";
import { CodexNativeSubagentSubmissionOwner } from "./native-subagent-submission-owner.js";
import { CodexNativeSubagentTurnObservation } from "./native-subagent-turn-observation.js";
import type { CodexServerNotification, JsonObject } from "./protocol.js";
import { isJsonObject } from "./protocol.js";
import { captureCodexTurnReceipt } from "./turn-router.js";

function finalRecoveredCompletion(recovery: HistoryCompletion) {
  const completion = recovery.completion;
  return completion && !isNoFinalCompletion(completion) ? completion : undefined;
}

function matchesAssignedRun(known: KnownChild, runId: string): boolean {
  return known.assignment.runId === runId;
}

function matchesRecoveredTurn(
  known: KnownChild,
  child: ChildState,
  recovery: ThreadRecovery,
): boolean {
  return (
    Boolean(recovery.nativeTurnId) &&
    recovery.nativeTurnId === child.nativeTurnId &&
    matchesAssignedRun(known, child.runId)
  );
}

function transferQueuedModelExecution(
  child: ChildState,
  pending: KnownChild["pendingTurns"][number],
): void {
  if (pending.modelSource) {
    releaseNativeModelExecution(child);
    child.modelExecution = pending.modelSource;
    pending.modelSource = undefined;
  }
  if (pending.cancelledModelTurnId === pending.turnId) {
    child.cancelledModelTurnId = pending.turnId;
  }
}

class Monitor {
  private readonly resolveNotificationState: ReturnType<
    typeof createCodexNativeSubagentNotificationRouter
  >;
  private readonly assignments: CodexNativeSubagentAssignmentInventory;
  private readonly submissions: CodexNativeSubagentSubmissionOwner;
  private readonly historyRecovery: CodexNativeSubagentHistoryRecovery;
  private readonly completionDelivery: CodexNativeSubagentCompletionDelivery;
  private readonly turnObservation: CodexNativeSubagentTurnObservation;
  private readonly recovery: CodexNativeSubagentRecoveryCoordinator;
  private readonly parentStates = new Map<string, ParentState>();
  private readonly admissionCustody: CodexNativeSubagentAdmissionCustody;
  private readonly retiredParentStates = new WeakSet<ParentState>();
  private readonly childStates = new Map<string, ChildState>();
  private readonly knownChildren = new Map<string, KnownChild>();
  private readonly childThreadIdsByAgentPath = new Map<string, string>();
  private readonly retiredChildren = new RetiredNativeChildPaths(this.childThreadIdsByAgentPath);
  private readonly interruptModelExecution?: MonitorOptions["interruptModelExecution"];
  private readonly interruptChildAndWait?: MonitorOptions["interruptChildAndWait"];
  private readonly cancellationReservations = new Map<
    ParentState,
    {
      params: NativeDescendantCancellation;
      accepted: boolean;
      lateAdmission: boolean;
    }
  >();
  private readonly cancellationTurnWaiters = new Map<ChildState, () => void>();
  private readonly removeNotificationHandler: () => void;
  private readonly removeCloseHandler: () => void;
  private readonly retainClient?: () => (() => void) | undefined;
  private readonly retainParentThread?: (threadId: string) => (() => void) | undefined;
  private readonly claimChildThread?: (threadId: string) => Promise<unknown>;
  private readonly retainChildThread?: (threadId: string) => Promise<unknown>;
  private readonly releaseChildThread?: (threadId: string) => Promise<unknown>;
  private readonly childCloses: CodexNativeSubagentCloseOwner;
  private readonly parentThreadRetentions = new Map<string, () => void>();
  private readonly sampledFinalAnswerReads = new Map<ParentState, Promise<void>>();
  private releaseClientRetention?: () => void;
  private disposed = false;
  private disposal?: Promise<void>;

  constructor(
    private readonly client: NativeSubagentMonitorClient,
    private readonly runtime: NativeSubagentMonitorRuntime = defaultNativeSubagentMonitorRuntime,
    options: MonitorOptions = {},
  ) {
    this.interruptModelExecution = options.interruptModelExecution;
    this.interruptChildAndWait = options.interruptChildAndWait;
    this.admissionCustody = new CodexNativeSubagentAdmissionCustody({
      parentStates: this.parentStates,
      knownChildren: this.knownChildren,
      childStates: this.childStates,
      runtime,
    });
    this.retainClient = options.retainClient;
    this.retainParentThread = options.retainParentThread;
    this.claimChildThread = options.claimChildThread;
    this.retainChildThread = options.retainChildThread;
    this.releaseChildThread = options.releaseChildThread;
    this.childCloses = new CodexNativeSubagentCloseOwner(client, {
      isParentCurrent: (state) => this.isCurrentParent(state),
      isParentRetired: (state) => this.retiredParentStates.has(state),
      knownChild: (id) => this.knownChildren.get(id),
      currentChild: (id) => this.currentChild(id),
      isRegisteredChild: (child) => this.childStates.get(child.runId) === child,
      captureForget: options.captureChildThreadForget,
      clearRecoveryTimers: (child) => this.recovery.clearRecoveryTimers(child),
      markTerminalThread: (id, parentId) => this.recovery.markTerminalThread(id, parentId),
      unregisterChild: (child) => this.unregisterChild(child, { retainSubscription: false }),
      releaseClientRetentionIfIdle: () => this.releaseClientRetentionIfIdle(),
      pruneParent: (state) => this.pruneParentIfUnused(state),
    });
    this.historyRecovery = new CodexNativeSubagentHistoryRecovery(
      client,
      this.knownChildren,
      this.childStates,
      (threadId, turnId, interrupted) =>
        this.submissions.hasSubmission(threadId, turnId, interrupted),
    );
    this.completionDelivery = new CodexNativeSubagentCompletionDelivery({
      deliver: (params) => runtime.deliverAgentHarnessCompletion(params),
      children: this.childStates,
      parents: this.parentStates,
      retiredParents: this.retiredParentStates,
      isParentThreadRetained: (parentThreadId) => this.parentThreadRetentions.has(parentThreadId),
      hasRestoration: (state, childThreadId) =>
        this.assignments.hasRestoration(state, childThreadId),
      unregisterChild: (child) => this.unregisterChild(child),
      abandon: (state, child, assertCurrent) =>
        this.assignments.abandon(state, child, assertCurrent),
      settleNestedCompletion: (state, child, assertCurrent) =>
        this.assignments.settleNestedCompletion(state, child, assertCurrent),
      readSampledFinalAnswers: (state) => this.readSampledFinalAnswers(state),
      releaseClientRetentionIfIdle: () => this.releaseClientRetentionIfIdle(),
    });
    this.turnObservation = new CodexNativeSubagentTurnObservation({
      emitTaskEvent: (child, event) => this.admissionCustody.emitEvent(child, event),
      currentChild: (id) => this.currentChild(id),
      dependencyRunId: (parentThreadId, childThreadId) => {
        const receiver = this.knownChildren.get(childThreadId);
        return receiver?.parent.parentThreadId === parentThreadId
          ? receiver.assignment.runId
          : undefined;
      },
      onTurnStarted: (child) => this.submissions.resumeActivity(child),
      onTurnEnded: (child) => {
        if (child.nativeTurnState) {
          releaseNativeDirectChild(child);
          releaseNativeModelExecution(child);
        }
        const state = this.parentStates.get(child.parentThreadId);
        return state ? this.recordObservedChildTurn(state, child) : undefined;
      },
    });
    this.recovery = new CodexNativeSubagentRecoveryCoordinator({
      isDisposed: () => this.disposed,
      isRegisteredChild: (child) => this.childStates.get(child.runId) === child,
      parentState: (id) => this.parentStates.get(id),
      reconcileChildState: (child) => this.reconcileChildState(child),
      processCompletion: (state, child, completion, eventAt) =>
        this.processCompletion(state, child, completion, eventAt),
    });
    this.removeNotificationHandler = client.addNotificationHandler((notification) =>
      this.processNotification(notification),
    );
    this.submissions = new CodexNativeSubagentSubmissionOwner({
      admissionCustody: this.admissionCustody,
      isCurrent: (state) => {
        if (!this.isCurrentParent(state)) {
          return false;
        }
        try {
          state.submissionStore?.assertCurrent();
          return true;
        } catch {
          return false;
        }
      },
      assertPersistenceCurrent: (state) => {
        if (
          this.retiredParentStates.has(state) ||
          (!this.disposed && this.parentStates.get(state.parentThreadId) !== state)
        ) {
          throw new Error("Native submission parent generation is no longer current.");
        }
      },
      parentOwner: (state, turnId) => this.resolveParentOwner(state, turnId),
      client: this.client,
      recovery: this.recovery,
      knownChildren: this.knownChildren,
      currentChild: (id) => this.currentChild(id),
      currentModelExecution: (id) =>
        currentNativeModelExecution(id, this.parentStates, this.knownChildren, this.childStates),
      restoreKnownChild: (state, assignment) => this.restoreKnownChild(state, assignment),
      prepareReceiver: (state, threadId) => this.prepareReceiverChild(state, threadId),
      registerChild: (state, assignment, childOptions) =>
        this.registerChildThread(state, assignment, childOptions),
      admitFollowup: (known, verifiedTurnId) =>
        this.admitFollowupChild(known, undefined, verifiedTurnId),
      resumeChild: (child) => this.resumeChild(child),
      completionChild: (id, turnId) => this.completionChild(id, turnId),
      completeChild: (notification, child, source, history) =>
        this.handleChildTurnCompletion(notification, child, source, history),
      replay: (notification, mode) => this.processNotification(notification, mode ?? "full"),
      startWait: (child, wait, project) => this.turnObservation.startWait(child, wait, project),
      retain: (state, threadId) => {
        const releases = [
          this.retainClient?.(),
          this.retainParentThread?.(state.parentThreadId),
          this.retainParentThread?.(threadId),
        ];
        return () => {
          for (const release of releases.splice(0)) {
            release?.();
          }
        };
      },
      hasObservationBacking: options.hasObservationBacking,
      acceptContinuation: (state, owner, threadId, call, modelOwner) => {
        if (!call.submissionId) {
          throw new Error("Codex model input admission requires its accepted submission ID");
        }
        this.observeParentInteraction(state, owner, threadId, undefined, {
          parentTurnId: call.parentTurnId,
          itemId: call.callId,
          modelSourceTurnId: call.submissionId,
          modelOwner,
        });
      },
      recordPendingAssignment: (state, receipt, nativeParentThreadId, answer) =>
        this.assignments.recordSubmission(state, receipt, nativeParentThreadId, answer),
      onSettled: (state) => this.pruneParentIfUnused(state),
    });
    this.assignments = new CodexNativeSubagentAssignmentInventory({
      assertCurrent: (state) => {
        if (
          this.retiredParentStates.has(state) ||
          (!this.disposed && this.parentStates.get(state.parentThreadId) !== state)
        ) {
          throw new Error("Native assignment parent is no longer current.");
        }
      },
      isCurrent: (state) => this.isCurrentParent(state),
      hasObservationBacking: (parentId, childId) => {
        const child = this.currentChild(childId);
        return (
          options.hasObservationBacking?.(
            parentId,
            childId,
            child?.terminal || child?.settledWithoutCompletion,
          ) ?? false
        );
      },
      isNativeChildThread: (threadId) => this.historyRecovery.isNativeChildThread(threadId),
      readHistory: (state, assignment, savedAssignments) =>
        this.historyRecovery.read(
          { ...assignment, nativeTurnId: assignment.nativeTurnId },
          {
            resumeInterrupted: assignment.recordedCompletion === undefined,
            restoreParentThreadId: assignment.nativeParentThreadId,
            savedAssignments,
            pendingInitialReceipt: this.resolveChildReceiptOwner(
              state,
              assignment.childThreadId,
            ).hasUnboundWait(assignment.childThreadId),
            predecessorNativeTurnId: assignment.submission?.predecessorNativeTurnId,
            recordedCompletion: assignment.recordedCompletion,
            initialAssignment: !readCodexNativeSubagentRunId(assignment.runId)?.turnId,
          },
        ),
      pendingReceiptPeers: (state, childThreadId, runId, recovery) =>
        this.resolveChildReceiptOwner(state, childThreadId).pendingPeers(
          runId,
          finalRecoveredCompletion(recovery)?.result,
        ),
      order: (state, pending, verified, observed) => {
        const trackers = new Map<CodexNativeSubagentDeliveryReceipts, SavedReceiptAssignment[]>([
          [state.deliveryReceipts, []],
        ]);
        for (const known of this.knownChildren.values()) {
          if (known.parent === state) {
            trackers.set(known.deliveryReceipts, []);
          }
        }
        const registered = new Map<string, ChildState>();
        if (state.historyOwner) {
          const owner = state.historyOwner;
          const byTurn = new Map<string, ChildState>();
          for (const child of this.childStates.values()) {
            if (
              child.nativeTurnId &&
              child.historyOwner &&
              matchesNativeAssignmentLifecycle(child.historyOwner, owner)
            ) {
              byTurn.set(codexNativeSubagentRunId(child.childThreadId, child.nativeTurnId), child);
            }
          }
          state.restoredRunIds = [];
          for (const entry of pending) {
            if (!matchesNativeAssignmentLifecycle(entry.owner, owner)) {
              continue;
            }
            const { childThreadId, nativeTurnId } = entry;
            const child =
              this.childStates.get(entry.runId) ??
              (nativeTurnId
                ? byTurn.get(codexNativeSubagentRunId(childThreadId, nativeTurnId))
                : undefined);
            if (
              child?.nativeParentThreadId === entry.nativeParentThreadId &&
              child.childThreadId === childThreadId
            ) {
              registered.set(entry.runId, child);
            }
            const runId = registered.get(entry.runId)?.runId ?? entry.runId;
            state.restoredRunIds.push(runId);
            const known = this.knownChildren.get(childThreadId);
            const target = this.resolveChildReceiptOwner(state, childThreadId);
            const history = observed?.childThreadId === childThreadId ? observed : undefined;
            const turn = history?.turns.find(
              (observedTurn) => observedTurn.turnId === nativeTurnId,
            );
            trackers.get(target)?.push({
              runId,
              childThreadId,
              nativeTurnId,
              predecessorNativeTurnId: entry.submission?.predecessorNativeTurnId,
              successorClaim:
                entry.recordedCompletion ||
                history?.awaitingSubmission === entry.runId ||
                turn?.state === "completed" ||
                turn?.state === "failed"
                  ? "none"
                  : turn?.state === "interrupted"
                    ? "interrupted"
                    : undefined,
              canRestoreAlone:
                Boolean(entry.recordedCompletion) ||
                Boolean(nativeTurnId && history?.resumed?.has(nativeTurnId)) ||
                turn?.state === "active",
              agentPaths: known?.parent === state ? known.agentPaths : undefined,
            });
          }
        }
        const verifiedRunIds = verified?.map((row) => row.runId);
        const latest = verified?.at(-1);
        if (latest && verified) {
          this.reconcileRestoredAssignment(state, registered, verified, latest, observed?.turns);
        }
        for (const [tracker, positions] of trackers) {
          this.completionDelivery.applyReceipts(state, tracker.reserve(positions, verifiedRunIds));
        }
        return registered;
      },
      restore: async (state, assignment, recovery, batch, worker, delivered, existing) => {
        if (existing) {
          const original = this.parentStates.get(existing.parentThreadId);
          if (
            original &&
            original.requesterSessionKey === state.requesterSessionKey &&
            original.historyOwner &&
            state.historyOwner &&
            matchesNativeAssignmentLifecycle(original.historyOwner, state.historyOwner)
          ) {
            original.assignmentStore = state.assignmentStore;
          }
          if (original !== state || existing.subscriptionClosed) {
            return;
          }
          if (recovery.agentPath) {
            this.registerAgentPath(state, existing.childThreadId, recovery.agentPath);
          }
          const known = this.knownChildren.get(existing.childThreadId);
          if (known?.parent === state && matchesRecoveredTurn(known, existing, recovery)) {
            this.recordRecoveredInterruptions(known, recovery);
          }
          if (
            recovery.nativeTurnState === "active" &&
            known &&
            matchesRecoveredTurn(known, existing, recovery) &&
            !known.pendingTurns.length &&
            !existing.terminal &&
            !existing.settledWithoutCompletion &&
            !existing.cancellationRequested
          ) {
            existing.nativeTurnState ??= "active";
          }
          if (existing.terminal || existing.cancellationRequested || !recovery.nativeTurnId) {
            return;
          }
          if (
            existing.nativeTurnId === recovery.nativeTurnId &&
            awaitsTurnDetails(existing) &&
            existing.completionCustody?.isCurrent() !== false
          ) {
            await this.processRecoveredCompletion(state, existing, recovery);
            return;
          }
          if (
            existing.nativeTurnId &&
            (!existing.settledWithoutCompletion ||
              !recovery.interruptedTurnIds?.has(existing.nativeTurnId))
          ) {
            return;
          }
        }
        const custody =
          !batch.deliveryOnly || recovery.resumable || finalRecoveredCompletion(recovery)
            ? batch.custody
            : this.submissions.recoverExecution(state, assignment.submission);
        if (!custody) {
          return;
        }
        if (existing?.settledWithoutCompletion && !recovery.resumable) {
          existing.completionCustody ??= custody.retain();
          this.admissionCustody.bindEventSink(existing);
          this.resumeChild(existing);
        }
        const current = this.knownChildren.get(assignment.childThreadId)?.assignment;
        const order = state.restoredRunIds ?? [];
        const currentIndex = current ? order.indexOf(current.runId) : -1;
        const replacesRecorded =
          current?.terminal &&
          recovery.nativeTurnState === "active" &&
          recovery.nativeTurnId === assignment.nativeTurnId &&
          worker.some((row) => row.runId === current.runId && row.recordedCompletion);
        const historical =
          current &&
          !replacesRecorded &&
          (currentIndex > order.indexOf(assignment.runId) ||
            ((currentIndex < 0 ||
              (assignment.recordedCompletion &&
                this.childStates.get(current.runId)?.nativeTurnState === "active")) &&
              current.nativeTurnId &&
              current.nativeTurnId !== recovery.nativeTurnId &&
              !recovery.precedingTurnIds?.has(current.nativeTurnId)));
        const child =
          existing ??
          this.registerChildThread(
            state,
            {
              runId: assignment.runId,
              childThreadId: assignment.childThreadId,
              nativeTurnId: assignment.nativeTurnId,
            },
            {
              admitAssignment: historical ? undefined : true,
              completionCustody: custody,
              historyOwner: assignment.owner,
              nativeParentThreadId: assignment.nativeParentThreadId,
              ...(recovery.agentPath ? { agentPath: recovery.agentPath } : {}),
            },
          );
        if (!child) {
          return;
        }
        const known = this.knownChildren.get(child.childThreadId);
        if (
          known?.parent === state &&
          known.nativeParentThreadId === assignment.nativeParentThreadId
        ) {
          // The reply already left the binding. Ignore a delayed start even
          // when the turn is missing from history, without inferring its status.
          for (const { nativeTurnId } of delivered) {
            if (nativeTurnId && !known.observedTurns.has(nativeTurnId)) {
              known.observedTurns.set(nativeTurnId, {});
            }
          }
        }
        child.recoverInitialAssignment = !readCodexNativeSubagentRunId(assignment.runId)?.turnId
          ? true
          : undefined;
        if (
          assignment.submission &&
          !assignment.recordedCompletion &&
          recovery.nativeTurnId === assignment.nativeTurnId &&
          !recovery.resumable
        ) {
          this.submissions.restoreAssignment(state, assignment.submission, custody);
        }
        this.recordRecoveredChildTurn(state, child, recovery);
        if (
          assignment.submission &&
          !assignment.recordedCompletion &&
          !recovery.resumable &&
          recovery.nativeTurnId &&
          recovery.nativeTurnId !== assignment.nativeTurnId &&
          recovery.interruptedTurnIds?.has(assignment.submission.submissionId)
        ) {
          this.submissions.transferResumed(state, assignment.submission);
        }
        if (recovery.resumable) {
          this.settleResumableChild(state, child, recovery.nativeTurnId);
        } else if (recovery.threadState === "active") {
          this.observeActiveChild(child);
        } else {
          await this.processRecoveredCompletion(state, child, recovery);
        }
      },
      dropInterrupted: (state, assignment, successor, acknowledged) => {
        const { runId, childThreadId, nativeTurnId, submission } = assignment;
        this.resolveChildReceiptOwner(state, childThreadId).dropInterrupted(runId);
        if (submission) {
          this.submissions.dropInterrupted(state, submission);
        }
        const child = this.childStates.get(runId);
        if (
          child?.parentThreadId === state.parentThreadId &&
          child.nativeParentThreadId === assignment.nativeParentThreadId &&
          child.childThreadId === childThreadId &&
          child.nativeTurnId === nativeTurnId &&
          child.historyOwner &&
          matchesNativeAssignmentLifecycle(child.historyOwner, assignment.owner) &&
          !child.terminal &&
          !child.cancellationRequested &&
          !child.pendingCompletion
        ) {
          const known = this.knownChildren.get(childThreadId);
          if (
            known?.parent === state &&
            matchesAssignedRun(known, runId) &&
            known.assignment.nativeTurnId === nativeTurnId
          ) {
            this.admitChildAssignment(
              known,
              { ...successor, nativeTurnId: successor.nativeTurnId },
              acknowledged !== undefined,
            );
            if (acknowledged && successor.nativeTurnId) {
              // The binding confirmed delivery of this successor. A late
              // start must not register it again or take the next request's slot.
              this.recordRecoveredInterruptions(known, acknowledged);
              known.observedTurns.set(successor.nativeTurnId, {
                state: acknowledged.nativeTurnState,
              });
              this.dropEndedTurns(known, new Set([successor.nativeTurnId]));
              known.turnId = known.pendingTurns.at(-1)?.turnId ?? successor.nativeTurnId;
              this.admitFollowupChild(known);
            }
          }
          this.unregisterChild(child);
        }
      },
      resumeWaiting: (state) => this.completionDelivery.resumeWaiting(state),
      onSettled: (state) => this.pruneParentIfUnused(state),
    });
    this.resolveNotificationState = createCodexNativeSubagentNotificationRouter({
      resolveNativeParentState: this.resolveNativeParentState.bind(this),
      parentState: (id) => this.parentStates.get(id),
      currentChild: this.currentChild.bind(this),
      resolveParentOwner: this.resolveParentOwner.bind(this),
      registerChildThread: this.registerChildThread.bind(this),
      registerDirectSpawnChild: (state, turnId, evidence, owner) =>
        this.admissionCustody.registerDirectSpawnChild(turnId, evidence, owner, (registration) =>
          this.registerChildThread(state, evidence.childThreadId, registration),
        ),
      observeParentInteraction: this.observeParentInteraction.bind(this),
      acceptInteraction: this.submissions.modelInputs.acceptInteraction,
      observeCall: this.submissions.modelInputs.observeCall,
    });
    this.removeCloseHandler = client.addCloseHandler(() => {
      void this.dispose().catch((error: unknown) => {
        embeddedAgentLog.warn("Failed to settle Codex native assignments after client closure", {
          error: formatErrorMessage(error),
        });
      });
    });
  }

  dispose(): Promise<void> {
    if (this.disposal) {
      return this.disposal;
    }
    this.disposed = true;
    this.submissions.beginDisposal();
    this.removeNotificationHandler();
    this.removeCloseHandler();
    for (const childState of this.childStates.values()) {
      try {
        this.turnObservation.invalidate(childState);
      } catch (error) {
        embeddedAgentLog.debug("Native activity invalidation lost its owner", {
          error: formatErrorMessage(error),
        });
      }
      this.recovery.clearRecoveryTimers(childState);
    }
    const parents = [...this.parentStates.values()];
    for (const state of parents) {
      this.assignments.retire(state);
      notifyNativeModelSourceWaiters(state);
    }
    const pending = parents.some(
      (state) => this.assignments.hasWrites(state) || this.submissions.hasCustody(state),
    );
    if (!pending) {
      this.finishDisposal();
    }
    this.disposal = (async () => {
      await Promise.allSettled(
        parents.flatMap((state) => [this.submissions.drain(state), this.assignments.drain(state)]),
      );
      if (pending) {
        await Promise.allSettled(
          parents.map(async (state) => {
            this.submissions.retryCompletionWrites(state);
            await this.assignments.drain(state);
          }),
        );
        this.finishDisposal();
        await Promise.allSettled(
          parents.flatMap((state) => [
            this.submissions.drain(state),
            this.assignments.drain(state),
          ]),
        );
      }
      for (const state of parents) {
        if (this.parentStates.get(state.parentThreadId) !== state) {
          state.submissionStore?.release?.();
        }
      }
    })();
    return this.disposal;
  }

  private finishDisposal(): void {
    this.submissions.dispose(this.childStates);
    for (const childState of this.childStates.values()) {
      releaseNativeDirectChild(childState);
      releaseNativeModelExecution(childState);
      if (childState.terminal && childState.pendingCompletion) {
        this.recovery.clearRecoveryTimers(childState);
        continue;
      }
      this.unregisterChild(childState);
    }
    this.releaseRetainedClient();
    for (const release of this.parentThreadRetentions.values()) {
      release();
    }
    this.parentThreadRetentions.clear();
    for (const state of this.parentStates.values()) {
      for (const owner of state.owners.values()) {
        releaseCompletionCustody(owner);
      }
      releaseNativeParentModelSources(state, this.knownChildren.values());
      state.owners.clear();
      state.turnIds.clear();
      notifyNativeModelSourceWaiters(state);
      this.childCloses.clear(state);
      this.completionDelivery.deliverDetached(state);
    }
    this.admissionCustody.retainOnly(() => false);
    for (const [parentThreadId] of this.parentStates) {
      if (!this.hasChildrenForParent(parentThreadId)) {
        this.parentStates.delete(parentThreadId);
      }
    }
    for (const known of this.knownChildren.values()) {
      known.pendingTurns.forEach(releaseCompletionCustody);
    }
    this.knownChildren.clear();
    this.childThreadIdsByAgentPath.clear();
  }

  registerParent(params: NativeParentRegistration): Promise<ParentRegistrationHandle> {
    return registerNativeSubagentParent(params, {
      states: this.parentStates,
      isClosed: () => this.disposed,
      isRetired: (state) => this.retiredParentStates.has(state),
      assertAdmissionCurrent: (input) => {
        for (const { params: request } of this.cancellationReservations.values()) {
          if (
            input.agentId === request.agentId &&
            input.requesterSessionKey === request.sessionKey &&
            input.historyOwner?.sessionId === request.sessionId &&
            input.historyOwner?.lifecycleRevision === request.lifecycleRevision &&
            request.acceptsRequest(input.requestCustody)
          ) {
            throw new Error("Codex descendant cancellation is still settling");
          }
        }
      },
      runtime: this.runtime,
      submissions: this.submissions,
      assignments: this.assignments,
      closes: this.childCloses,
      deliverDetached: (state) => {
        const read = this.readSampledFinalAnswers(state);
        if (!read) {
          this.completionDelivery.deliverDetached(state);
          return undefined;
        }
        return read.then(() => this.completionDelivery.deliverDetached(state));
      },
      drainAdmissions: (state, owner, turnId) =>
        this.drainPendingChildAdmissionEvidence(state, owner, turnId, true),
      clearAdmissions: () => this.clearUnconsumablePendingChildAdmissionEvidence(),
      prune: (state) => this.pruneParentIfUnused(state),
      pendingChildren: (state) =>
        listNativePendingChildren(
          listNativeRequesterParents(this.parentStates, state),
          this.childStates,
          this.knownChildren,
        ),
      interruptModelExecution: this.interruptModelExecution,
    });
  }

  async withDescendantCancellation<T>(
    params: NativeDescendantCancellation,
    run: (cancel: () => Promise<NativeDescendantCancellationResult>) => Promise<T>,
  ): Promise<T> {
    params.assertCurrent();
    params.assertBindingCurrent?.();
    const { matchesOwner, matches, states } = captureNativeCancellationSelection(
      this.parentStates.get(params.parentThreadId),
      this.parentStates.values(),
      this.childStates.values(),
      params,
    );
    const assertCustodyCurrent = () => {
      params.assertCurrent();
      if (
        this.disposed ||
        states.some(
          (state) =>
            !this.isCurrentParent(state) ||
            !matches(state) ||
            !this.cancellationReservations.has(state),
        )
      ) {
        throw new Error("Codex descendant cancellation reservation changed");
      }
    };
    const assertCurrent = () => {
      assertCustodyCurrent();
      params.assertBindingCurrent?.();
      for (const state of states) {
        state.assignmentStore?.assertCurrent();
      }
    };
    if (states.some((state) => this.cancellationReservations.has(state))) {
      throw new Error("Codex descendants already have a cancellation owner");
    }
    const reservation = {
      params,
      accepted: false,
      lateAdmission: false,
    };
    for (const state of states) {
      this.cancellationReservations.set(state, reservation);
    }
    let consumed = false;
    try {
      const cancellationResult = await run(async () => {
        assertCurrent();
        if (consumed) {
          throw new Error("Codex descendant cancellation was already consumed");
        }
        consumed = true;
        reservation.accepted = true;
        const deadline = performance.now() + CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS;
        const registrations = states.flatMap((state) =>
          [...(state.pendingRegistrations ?? [])].filter(matchesOwner),
        );
        const registrationResults = Promise.allSettled(
          registrations.map((owner) =>
            waitForNativeCancellationWork(
              this.client,
              owner.registrationSettled ??
                Promise.reject(new Error("Codex pending registration has no settlement owner")),
              deadline,
            ),
          ),
        );
        const { matches: matchesChild, selected } = captureNativeCancellationChildren(
          this.childStates.values(),
          states,
          params,
          matchesOwner,
        );
        const owners = new Set(
          states.flatMap((state) => [
            ...state.owners.values(),
            ...(state.pendingRegistrations ?? []),
          ]),
        );
        const addOwner = (owner: ParentOwner | undefined) => {
          if (owner) {
            owners.add(owner);
          }
        };
        for (const known of this.knownChildren.values()) {
          if (states.includes(known.parent)) {
            for (const pending of known.pendingTurns) {
              addOwner(pending.admittedOwner);
              addOwner(pending.modelSource?.owner);
            }
          }
        }
        for (const entries of this.admissionCustody.entries.values()) {
          for (const evidence of entries) {
            if (
              evidence.kind === "interaction" &&
              states.some((state) => state.parentThreadId === evidence.parentThreadId)
            ) {
              addOwner(evidence.owner);
              addOwner(evidence.modelOwner);
              addOwner(evidence.modelSource?.owner);
            }
          }
        }
        for (const child of selected) {
          addOwner(child.modelExecution?.owner);
          addOwner(child.directOwner);
        }
        for (const owner of owners) {
          if (matchesOwner(owner)) {
            owner.descendantsCancelled = true;
          }
        }
        const results = await Promise.allSettled(
          selected.map(async (child) => {
            const state = states.find(
              (candidate) => candidate.parentThreadId === child.parentThreadId,
            );
            if (!state) {
              throw new Error("Codex descendant requester owner changed");
            }
            let turnId = child.nativeTurnId;
            const requesterTurnRunId = child.requesterTurnRunId;
            const requestCustody = child.requestCustody;
            const cancelProcesses = child.cancelProcesses;
            const assertChildCustody = () => {
              assertCustodyCurrent();
              if (
                this.childStates.get(child.runId) !== child ||
                this.currentChild(child.childThreadId) !== child ||
                (turnId !== undefined && child.nativeTurnId !== turnId) ||
                child.requesterTurnRunId !== requesterTurnRunId ||
                child.requestCustody !== requestCustody ||
                child.cancelProcesses !== cancelProcesses ||
                !params.acceptsRequest(requestCustody) ||
                !matchesChild(child) ||
                (child.completionCustody && !child.completionCustody.isCurrent())
              ) {
                throw new Error("Codex descendant assignment changed before cancellation");
              }
            };
            const assertChild = () => {
              assertCurrent();
              assertChildCustody();
            };
            assertChild();
            if (!child.terminal) {
              child.cancellationRequested = true;
              if (!turnId) {
                const observed = createDeferred<void>();
                this.cancellationTurnWaiters.set(child, () => observed.resolve());
                try {
                  if (!child.nativeTurnId && !child.terminalHandling) {
                    await waitForNativeCancellationWork(this.client, observed.promise, deadline);
                  }
                } finally {
                  this.cancellationTurnWaiters.delete(child);
                }
                assertCurrent();
                if (child.requesterTurnRunId !== requesterTurnRunId) {
                  throw new Error(
                    "Codex descendant requester changed while awaiting its native turn",
                  );
                }
                turnId = child.nativeTurnId;
              }
              if (!child.terminalHandling) {
                assertChild();
                if (child.nativeTurnState === "interrupted") {
                  child.terminalHandling = this.cancelInterruptedChild(state, child);
                } else {
                  const remaining = deadline - performance.now();
                  if (!turnId || !this.interruptChildAndWait || remaining <= 0) {
                    throw new Error("Codex descendant has no exact cancellable native turn");
                  }
                  const terminal = await this.interruptChildAndWait(
                    child.childThreadId,
                    turnId,
                    assertChild,
                    remaining,
                  );
                  assertCurrent();
                  if (!terminal) {
                    throw new Error(
                      "Codex descendant interruption did not reach its native terminal",
                    );
                  }
                }
              }
              const terminalHandling = child.terminalHandling;
              if (!terminalHandling && !child.terminal) {
                throw new Error("Codex descendant terminal has not reached its completion owner");
              }
              await terminalHandling;
              assertCurrent();
            }
            await this.completionDelivery.join(child);
            assertCurrent();
            const cancelled =
              child.cancellationRequested && child.pendingCompletion?.status === "cancelled";
            if (child.cancellationRequested && this.childStates.get(child.runId) === child) {
              assertChild();
              if (!turnId || !cancelProcesses) {
                throw new Error("Codex descendant process cleanup has no exact execution owner");
              }
              await cancelProcesses(child.childThreadId, turnId, assertChild);
              assertChild();
              if (!cancelled) {
                child.cancellationRequested = undefined;
                await this.completionDelivery.deliverPending(state, child);
                assertCurrent();
              }
            }
            if (cancelled && this.childStates.get(child.runId) === child) {
              assertChild();
              await this.submissions.settleCancelled(state, child, assertChildCustody);
              assertChild();
              await this.assignments.acknowledge(state, child, assertChildCustody);
              assertChild();
              this.unregisterChild(child);
            }
            if (this.childStates.get(child.runId) === child) {
              throw new Error("Codex descendant completion delivery remains unsettled");
            }
            if (!cancelled) {
              await this.assignments.drain(state);
              await this.submissions.drain(state);
              assertCurrent();
            }
            if (
              child.requesterTurnRunId !== requesterTurnRunId ||
              child.requestCustody !== requestCustody ||
              !matchesChild(child)
            ) {
              throw new Error("Codex descendant requester changed during settlement");
            }
            return {
              killed: cancelled ? 1 : 0,
              cancelledRequesters:
                cancelled && requesterTurnRunId
                  ? [
                      {
                        agentId: params.agentId,
                        sessionKey: params.sessionKey,
                        sessionId: params.sessionId,
                        lifecycleRevision: params.lifecycleRevision,
                        requesterTurnRunId,
                      },
                    ]
                  : [],
            };
          }),
        );
        return collectNativeCancellationResult({
          results,
          registrations: registrationResults,
          assertCurrent,
          children: this.knownChildren,
          parents: states,
          hasLateAdmission: () => reservation.lateAdmission,
        });
      });
      assertCurrent();
      return cancellationResult;
    } finally {
      for (const state of states) {
        this.cancellationReservations.delete(state);
        this.pruneParentIfUnused(state);
      }
      if (reservation.accepted) {
        for (const known of this.knownChildren.values()) {
          if (
            states.includes(known.parent) &&
            known.assignment.terminal &&
            known.pendingTurns[0]?.completion
          ) {
            this.admitFollowupChild(known);
          }
        }
      }
    }
  }

  captureModelSource(
    request: NativeModelSourceRequest,
  ): Promise<NativeModelSourceCapture | undefined> {
    return this.submissions.withModelTurn(request, () => this.captureAdmittedModelSource(request));
  }

  private async captureAdmittedModelSource(
    request: NativeModelSourceRequest,
  ): Promise<NativeModelSourceCapture | undefined> {
    const capture = await captureNativeModelSource(request, {
      parents: this.parentStates,
      children: this.childStates,
      knownChildren: this.knownChildren,
      admissions: this.admissionCustody.entries,
      assertInputCurrent: (threadId, owner) =>
        this.submissions.modelInputs.assertModelInputCurrent(threadId, owner),
      hasPendingInput: (input) => this.submissions.modelInputs.hasPendingModelInput(input),
      onExecutionAdmitted: (known) => {
        this.admitFollowupChild(known);
      },
      registerChildExecution: (state, modelRequest, agentPath, completionCustody) => {
        this.registerChildThread(
          state,
          {
            runId: codexNativeSubagentRunId(modelRequest.threadId, modelRequest.turnId),
            childThreadId: modelRequest.threadId,
            nativeTurnId: modelRequest.turnId,
          },
          {
            agentPath,
            completionCustody,
            nativeParentThreadId: modelRequest.parentThreadId,
            observedTurns: [{ turnId: modelRequest.turnId, state: "active" }],
          },
        );
      },
      isCurrent: (state) => this.isCurrentParent(state),
    });
    if (!capture) {
      return undefined;
    }
    try {
      const known = this.knownChildren.get(request.threadId);
      if (known && this.admissionCustody.entries.size) {
        this.clearUnconsumablePendingChildAdmissionEvidence();
      }
      const child = known ? this.admitFollowupChild(known) : undefined;
      if (child?.nativeTurnId === request.turnId && child.settledWithoutCompletion) {
        this.resumeChild(child);
      }
      await this.persistModelAssignment(request, capture);
      request.signal?.throwIfAborted();
      capture.assertCurrent();
      return capture;
    } catch (error) {
      capture.release();
      throw error;
    }
  }

  private async persistModelAssignment(
    request: NativeModelSourceRequest,
    capture: NativeModelSourceCapture,
  ): Promise<void> {
    const known = this.knownChildren.get(request.threadId);
    const store = known?.parent.assignmentStore;
    if (!known || !store) {
      return;
    }
    const state = known.parent;
    const child = this.currentChild(request.threadId);
    const current = child?.nativeTurnId === request.turnId ? child : undefined;
    const pending = known.pendingTurns.find((turn) => turn.turnId === request.turnId);
    const owner = current?.historyOwner ?? state.historyOwner;
    if (!owner || (!current && !pending?.modelSource)) {
      throw new Error("Native model execution has no exact assignment owner.");
    }
    const assertCurrent = () => {
      request.signal?.throwIfAborted();
      capture.assertCurrent();
      if (
        !this.isCurrentParent(state) ||
        this.knownChildren.get(request.threadId) !== known ||
        (current
          ? this.currentChild(request.threadId) !== current ||
            current.terminal ||
            current.settledWithoutCompletion ||
            current.nativeTurnId !== request.turnId
          : !pending || !known.pendingTurns.includes(pending) || !pending.modelSource)
      ) {
        throw new Error("Native model execution assignment changed before admission.");
      }
    };
    assertCurrent();
    await this.assignments.recordExecution(
      state,
      {
        runId: current?.runId ?? codexNativeSubagentRunId(request.threadId, request.turnId),
        childThreadId: request.threadId,
        nativeTurnId: request.turnId,
        nativeParentThreadId: known.nativeParentThreadId,
        owner,
      },
      assertCurrent,
    );
    await store.assertCurrentAsync();
    assertCurrent();
    if (
      current?.modelExecution?.executionOwner.turnId === request.turnId &&
      !known.pendingTurns.length
    ) {
      current.nativeTurnState ??= "active";
    }
  }

  resolveModelThreadId(turnId: string): string | undefined {
    return resolveNativeModelThreadId(
      turnId,
      this.parentStates,
      this.knownChildren,
      this.childStates,
      (state) => !this.disposed && !this.retiredParentStates.has(state),
    );
  }

  prepareModelInput(request: NativeModelToolInputRequest): Promise<void> {
    return prepareNativeModelToolInput(request, {
      client: this.client,
      parents: this.parentStates,
      children: this.childStates,
      knownChildren: this.knownChildren,
      isCurrent: (state) => this.isCurrentParent(state),
      interruptModelExecution: this.interruptModelExecution,
      currentModelExecution: (threadId) =>
        currentNativeModelExecution(
          threadId,
          this.parentStates,
          this.knownChildren,
          this.childStates,
        ),
      admissions: this.admissionCustody.entries,
      canPrepareReceiver: (state, threadId) => this.canPrepareReceiverChild(state, threadId),
      retiredChildren: this.retiredChildren,
      prepareReceiver: (state, threadId, nativeParentThreadId) =>
        this.prepareReceiverChild(state, threadId, nativeParentThreadId),
      registerChildThread: (state, threadId, options) =>
        this.registerChildThread(state, threadId, options),
      admit: (state, owner, input, count, preparedOwner) =>
        this.submissions.modelInputs.admitModelInput(state, owner, input, count, preparedOwner),
    });
  }

  releasePendingModelInputs(threadId: string): void {
    this.submissions.modelInputs.retireReceiverModelInputs(threadId);
    releasePendingNativeModelInputs(threadId, this.admissionCustody.entries);
    this.clearUnconsumablePendingChildAdmissionEvidence();
    notifyNativeModelSourceChange("thread/closed", this.parentStates.values());
  }

  retireParent(parentThreadIdInput: string): Promise<void> {
    const current = this.parentStates.get(parentThreadIdInput.trim());
    const states = current ? listNativeRequesterParents(this.parentStates, current) : [];
    for (const state of states) {
      this.retiredParentStates.add(state);
    }
    const settlements: Promise<void>[] = [];
    for (const state of states) {
      const parentThreadId = state.parentThreadId;
      this.assignments.retire(state);
      this.submissions.retire(state);
      for (const owner of state.owners.values()) {
        releaseCompletionCustody(owner);
      }
      releaseNativeParentModelSources(state, this.knownChildren.values());
      state.owners.clear();
      this.childCloses.clear(state);
      this.admissionCustody.retainOnly((evidence) => evidence.parentThreadId !== parentThreadId);
      settlements.push(
        (async () => {
          await Promise.allSettled([this.submissions.drain(state), this.assignments.drain(state)]);
          await Promise.all(
            [...this.childStates.values()]
              .filter((child) => child.parentThreadId === parentThreadId)
              .map((child) => this.childCloses.retireChild(state, child)),
          );
          await this.assignments.drain(state);
          this.pruneParentIfUnused(state);
        })(),
      );
      this.pruneParentIfUnused(state);
      notifyNativeModelSourceWaiters(state);
    }
    return Promise.allSettled(settlements).then((results) => {
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Codex native parent retirement did not settle.", {
          cause: errors[0],
        });
      }
    });
  }

  private async processNotification(
    notification: CodexServerNotification,
    replay?: "full" | "recovery" | "history",
  ): Promise<void> {
    if (!NATIVE_SUBAGENT_NOTIFICATION_METHODS.has(notification.method)) {
      return;
    }
    const handled = this.handleNotification(notification, replay);
    notifyNativeModelSourceChange(notification.method, this.parentStates.values());
    try {
      await handled;
    } finally {
      notifyNativeModelSourceChange(notification.method, this.parentStates.values());
    }
  }

  private async handleNotification(
    notification: CodexServerNotification,
    replay?: "full" | "recovery" | "history",
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    const params = isJsonObject(notification.params) ? notification.params : undefined;
    const startedThread = isJsonObject(params?.thread) ? params.thread : undefined;
    const threadId =
      readString(params, "threadId")?.trim() ?? readString(startedThread, "id")?.trim();
    const threadStatus = isJsonObject(params?.status)
      ? normalizeIdentifier(readString(params.status, "type"))
      : undefined;
    const loadOwner = threadId
      ? (this.parentStates.get(threadId) ?? this.knownChildren.get(threadId))
      : undefined;
    if (
      loadOwner &&
      (notification.method === "thread/started" ||
        notification.method === "thread/closed" ||
        (notification.method === "thread/status/changed" && threadStatus))
    ) {
      const loaded = notification.method !== "thread/closed" && threadStatus !== "notloaded";
      if (loadOwner.nativeLoad?.loaded !== loaded) {
        loadOwner.nativeLoad = { loaded };
      }
    }
    if (!replay && threadId && !this.submissions.admitNotification(threadId, notification)) {
      return;
    }
    if (notification.method === "thread/closed") {
      const closedThreadId = readString(params, "threadId");
      if (closedThreadId) {
        this.releasePendingModelInputs(closedThreadId);
      }
      closeNativeModelChild(
        readString(params, "threadId"),
        this.knownChildren,
        this.childStates,
        (state) => this.pruneParentIfUnused(state),
      );
      return;
    }
    if (
      params &&
      notification.method === "turn/started" &&
      !this.observeNativeChildTurnStart(params)
    ) {
      return;
    }
    if (notification.method === "turn/completed" && params) {
      const known = this.knownChildren.get(readString(params, "threadId") ?? "");
      const turn = isJsonObject(params.turn) ? params.turn : undefined;
      const turnId = readString(turn, "id");
      const pending = known?.pendingTurns.find((candidate) => candidate.turnId === turnId);
      const end = readNativeTurnEnd(turn);
      if (known && pending?.completion) {
        if (retainTurnCompletion(pending, notification)) {
          this.submissions.settleQueuedExecution(known, pending);
        }
        return;
      }
      if (pending) {
        pending.state = end;
      }
      const observed = turnId ? known?.observedTurns.get(turnId) : undefined;
      if (observed) {
        observed.state = end;
      }
      if (
        pending &&
        known &&
        turn &&
        end &&
        this.submissions.hasSubmission(known.assignment.childThreadId, pending.turnId)
      ) {
        pending.completion = notification;
        this.submissions.settleQueuedExecution(known, pending);
        if (!pending.admittedSubmission) {
          this.submissions.observeTurn(known.assignment.childThreadId, turn);
        } else if (
          known.assignment.terminal ||
          this.currentChild(known.assignment.childThreadId)?.nativeTurnState === "interrupted"
        ) {
          this.admitFollowupChild(known);
        }
        return;
      }
    }
    if (
      params &&
      (notification.method === "turn/started" || notification.method === "turn/completed") &&
      isJsonObject(params.turn)
    ) {
      this.submissions.observeTurn(readString(params, "threadId") ?? "", params.turn);
    }
    const nativeNotification = readCodexNativeSubagentNotification(notification);
    const receiptTurn = readString(params, "turnId");
    const receiptParent =
      nativeNotification.receipts.length && threadId ? this.parentStates.get(threadId) : undefined;
    const arrivalOwner = receiptParent && nativeParentCompletionOwner(receiptParent, receiptTurn);
    const waitCallId =
      !replay &&
      notification.method === "item/completed" &&
      isJsonObject(params?.item) &&
      params.item.tool === "wait"
        ? readString(params.item, "id")
        : undefined;
    const capture = () =>
      receiptParent && receiptTurn
        ? arrivalOwner?.captureNativeWaitDecisions?.(
            receiptParent.parentThreadId,
            receiptTurn,
            waitCallId,
          )
        : undefined;
    const receiptContext =
      !replay && arrivalOwner?.captureNativeWaitDecisions && receiptParent && params
        ? captureCodexTurnReceipt(this.client, receiptParent.parentThreadId, params, capture)
        : undefined;
    const immediateGroup = receiptContext ? undefined : capture();
    if (
      notification.method === "rawResponseItem/completed" &&
      params &&
      isJsonObject(params.item)
    ) {
      const parent = this.resolveNativeParentState(readString(params, "threadId") ?? "");
      if (parent) {
        this.submissions.observeOutput(parent, readString(params, "turnId"), params.item);
        await this.submissions.settleWrites(parent);
        if (!this.isCurrentParent(parent)) {
          return;
        }
      }
    }
    const notificationState = this.resolveNotificationState(notification);
    const parent = threadId ? this.parentStates.get(threadId) : undefined;
    if (parent) {
      observeNativeParentTurn(parent, notification);
    }
    const notificationTurnId =
      readString(params, "turnId") ??
      (isJsonObject(params?.turn) ? readString(params.turn, "id") : undefined);
    if (!notificationState && !parent && (!threadId || !this.currentChild(threadId))) {
      if (!threadId || notification.method !== "turn/completed") {
        return;
      }
      if (!notificationTurnId || !this.completionChild(threadId, notificationTurnId)) {
        await this.assignments.observeUnboundCompletion(threadId);
        return;
      }
    }
    const pendingTurns = threadId ? this.knownChildren.get(threadId)?.pendingTurns : undefined;
    const pendingNativeTurn = pendingTurns?.some(
      (pending) => !notificationTurnId || pending.turnId === notificationTurnId,
    );
    if (pendingNativeTurn && threadId) {
      const previous = this.currentChild(threadId);
      if (previous) {
        void this.recovery.reconcileRegisteredChild(previous).catch((error: unknown) => {
          logRecoveryFailure(threadId, error);
          this.recovery.scheduleRecoveryPoll(previous);
        });
      }
    }
    const isChildClose = isCodexNativeSubagentCloseNotification(notification);
    if (notificationState && isChildClose) {
      await this.childCloses.observe(notification, notificationState);
    }
    if (this.disposed || (notificationState && !this.isCurrentParent(notificationState))) {
      return;
    }
    const childState = threadId && !pendingNativeTurn ? this.currentChild(threadId) : undefined;
    const recipient = nativeNotification.receipts.length
      ? arrivalOwner
      : parent && nativeParentCompletionOwner(parent, receiptTurn);
    if (
      parent &&
      recipient &&
      receiptTurn &&
      (!nativeNotification.receipts.length || parent === receiptParent)
    ) {
      const apply = (receiptGroup: ReturnType<typeof capture>) => {
        if (
          this.disposed ||
          !this.isCurrentParent(parent) ||
          !isCapturedNativeReceiptCurrent(parent, receiptTurn, recipient)
        ) {
          return;
        }
        observeCodexNativeSubagentDeliveryReceipts({
          state: parent,
          notification: nativeNotification,
          explicitWait: waitCallId !== undefined,
          captureWaits:
            receiptGroup &&
            ((tracker, refresh) =>
              receiptGroup(tracker, () => {
                if (
                  this.isCurrentParent(parent) &&
                  isCapturedNativeReceiptCurrent(parent, receiptTurn, recipient)
                ) {
                  refresh();
                }
              })),
          knownChildren: this.knownChildren.values(),
          canSettleEarly: (runId) => this.completionDelivery.canSettleEarly(runId),
          applyReceipts: (runIds) => this.completionDelivery.applyReceipts(parent, runIds),
        });
      };
      if (receiptContext) {
        receiptContext(apply);
      } else {
        apply(immediateGroup);
      }
    }
    if (
      replay !== "recovery" &&
      childState &&
      !childState.terminal &&
      (!pendingTurns?.length || notification.method === "turn/completed")
    ) {
      this.turnObservation.emitChildTaskActivity(notification, childState);
    }
    if (!pendingNativeTurn) {
      await this.handleChildTurnCompletion(
        notification,
        childState,
        replay === "history" ? "history" : "notification",
      );
    }
    if (
      !pendingNativeTurn &&
      notification.method === "thread/status/changed" &&
      threadId &&
      threadStatus
    ) {
      if (threadStatus !== "systemerror") {
        if (childState) {
          this.recovery.clearSystemErrorFallback(childState);
        }
      } else {
        if (childState && !childState.settledWithoutCompletion && !awaitsTurnDetails(childState)) {
          this.resumeChild(childState, { scheduleRecovery: false });
          this.recovery.setRecoveryFallback(
            childState,
            systemErrorFallbackCompletion(childState.childThreadId),
            Date.now(),
          );
        }
        void this.reconcileChildThread(threadId)
          .catch((error: unknown) => {
            logRecoveryFailure(threadId, error);
            return false;
          })
          .then((reconciled) => {
            if (!reconciled && childState && this.currentChild(threadId) === childState) {
              this.recovery.scheduleRecoveryPoll(childState);
            }
          });
      }
    }
    await this.handleCompletionNotification(nativeNotification);
  }

  private resumeChild(childState: ChildState, options: { scheduleRecovery?: boolean } = {}): void {
    if (childState.terminal) {
      return;
    }
    this.observeActiveChild(childState);
    this.recovery.clearRecoveryTimers(childState);
    childState.recoveryAttempt = 0;
    if (options.scheduleRecovery !== false) {
      this.recovery.scheduleRecoveryPoll(childState);
    }
  }

  private observeActiveChild(childState: ChildState): void {
    childState.settledWithoutCompletion = false;
    childState.fallbackCompletion = undefined;
    this.releaseClientRetention ??= this.retainClient?.();
    this.retainParentThreadForChild(childState.parentThreadId);
  }

  private settleResumableChild(
    state: ParentState,
    childState: ChildState,
    interruptedTurnId: string | undefined,
  ): void {
    if (childState.terminal || childState.nativeTurnId !== interruptedTurnId) {
      return;
    }
    childState.settledWithoutCompletion = true;
    this.submissions.settleChildInput(state, childState);
    releaseCompletionCustody(childState);
    childState.emitEvent = undefined;
    childState.fallbackCompletion = undefined;
    releaseNativeDirectChild(childState);
    releaseNativeModelExecution(childState);
    this.recovery.clearRecoveryTimers(childState);
    this.releaseParentThreadIfChildrenSettled(childState.parentThreadId);
    this.releaseClientRetentionIfIdle();
  }

  private completionChild(threadId: string, turnId: string, current = this.currentChild(threadId)) {
    if (current?.nativeTurnId === turnId) {
      return current;
    }
    const known = this.knownChildren.get(threadId);
    if (known) {
      for (const child of this.childStates.values()) {
        if (
          child.childThreadId === threadId &&
          child.nativeTurnId === turnId &&
          child.parentThreadId === known.parent.parentThreadId &&
          child.deliveryReceipts === known.deliveryReceipts &&
          !child.terminal &&
          !child.settledWithoutCompletion &&
          !child.cancellationRequested &&
          awaitsTurnDetails(child)
        ) {
          return child;
        }
      }
    }
    return current;
  }

  private handleChildTurnCompletion(
    notification: CodexServerNotification,
    observedChild: ChildState | undefined,
    source: "history" | "notification",
    history?: HistoryCompletion,
  ): Promise<void> {
    if (notification.method !== "turn/completed") {
      return Promise.resolve();
    }
    const params = isJsonObject(notification.params) ? notification.params : undefined;
    const childThreadId = readString(params, "threadId")?.trim();
    const turn = isJsonObject(params?.turn) ? params.turn : undefined;
    const turnId = readString(turn, "id");
    const childState =
      childThreadId && turnId
        ? this.completionChild(childThreadId, turnId, observedChild)
        : observedChild;
    const state = childState ? this.parentStates.get(childState.parentThreadId) : undefined;
    if (
      !state ||
      !childState ||
      childState.childThreadId !== childThreadId ||
      !turn ||
      childState.terminal
    ) {
      return Promise.resolve();
    }
    if (childState.nativeTurnId && turnId !== childState.nativeTurnId) {
      return Promise.resolve();
    }
    const fallback = childState.fallbackCompletion;
    if (
      childState.terminalHandling ||
      childState !== observedChild ||
      (fallback?.statusLabel === "task_failed" && !childState.cancellationRequested)
    ) {
      const incoming =
        turnId && turnId === childState.nativeTurnId
          ? history
            ? history.completion
            : readTurnCompletion(turn, childThreadId, source)
          : undefined;
      if (
        !incoming ||
        childState.cancellationRequested ||
        (childState.terminalHandling && !awaitsTurnDetails(childState)) ||
        (fallback && isNoFinalCompletion(incoming)) ||
        (fallback?.statusLabel === "task_failed" &&
          (incoming.status !== "failed" || !readTurnFailure(turn, source)))
      ) {
        return childState.terminalHandling ?? Promise.resolve();
      }
    }
    const handling = this.completeChildTurn(state, childState, turn, source, history);
    childState.terminalHandling = handling;
    this.cancellationTurnWaiters.get(childState)?.();
    void handling
      .finally(() => {
        if (childState.terminalHandling === handling && !childState.cancellationRequested) {
          childState.terminalHandling = undefined;
        }
      })
      .catch(() => {});
    return handling;
  }

  private async completeChildTurn(
    state: ParentState,
    childState: ChildState,
    turn: JsonObject,
    source: "history" | "notification",
    history?: HistoryCompletion,
  ): Promise<void> {
    const turnId = readString(turn, "id");
    const status = normalizeIdentifier(readString(turn, "status"));
    if (status === "interrupted") {
      this.removePendingSpawnAdmissionEvidenceForChild(childState.childThreadId);
      this.rejectPendingDirectChild(
        state,
        childState.childThreadId,
        "Codex child turn interrupted",
      );
      if (childState.cancellationRequested) {
        await this.cancelInterruptedChild(state, childState);
      } else {
        this.settleResumableChild(state, childState, turnId);
      }
      return;
    }
    if (status === "completed" || status === "failed") {
      const latestTurnId = this.knownChildren.get(childState.childThreadId)?.turnId;
      if (!latestTurnId || latestTurnId === turnId) {
        this.recovery.markTerminalThread(childState.childThreadId, state.parentThreadId);
        this.rejectPendingDirectChild(
          state,
          childState.childThreadId,
          "Codex child turn completed",
        );
        this.removePendingSpawnAdmissionEvidenceForChild(childState.childThreadId);
      }
      releaseNativeDirectChild(childState);
      releaseNativeModelExecution(childState);
    }
    if (history) {
      await this.processRecoveredCompletion(state, childState, history);
      return;
    }
    const completion = readTurnCompletion(turn, childState.childThreadId, source);
    if (!completion) {
      return;
    }
    await this.processObservedCompletion(state, childState, completion);
  }

  private cancelInterruptedChild(state: ParentState, child: ChildState): Promise<void> {
    return this.processCompletion(state, child, {
      childThreadId: child.childThreadId,
      status: "cancelled",
      statusLabel: "interrupted",
      result: "Cancelled by the requester.",
    });
  }

  readNativeSubagents(request: NativeSubagentsReadRequest) {
    return readNativeSubagentObservations(request, {
      states: this.parentStates,
      children: this.childStates,
      knownChildren: this.knownChildren,
      isCurrent: (state) => this.isCurrentParent(state),
    });
  }

  async reconcileChildThread(childThreadIdInput: string): Promise<boolean> {
    const childState = this.currentChild(childThreadIdInput.trim());
    return childState ? this.recovery.reconcileRegisteredChild(childState) : false;
  }

  private async handleCompletionNotification(parsed: CodexNativeSubagentNotification) {
    const state = parsed.threadId ? this.parentStates.get(parsed.threadId) : undefined;
    if (!state) {
      return;
    }
    for (const nativeCompletion of parsed.completions) {
      const childThreadId = this.childThreadIdsByAgentPath.get(
        buildParentAgentPathKey(state.parentThreadId, nativeCompletion.agentPath),
      );
      const childState = childThreadId ? this.currentChild(childThreadId) : undefined;
      if (!childState || childState.parentThreadId !== state.parentThreadId) {
        embeddedAgentLog.warn("Ignoring completion for unknown Codex child", {
          parentThreadId: state.parentThreadId,
          agentPath: nativeCompletion.agentPath,
        });
        continue;
      }
      if (
        childState.terminal ||
        childState.nativeTurnId ||
        readCodexNativeSubagentRunId(childState.runId)?.turnId ||
        this.knownChildren.get(childState.childThreadId)?.pendingTurns.length
      ) {
        continue;
      }
      await this.processObservedCompletion(state, childState, {
        childThreadId: childState.childThreadId,
        status: nativeCompletion.status,
        statusLabel: nativeCompletion.statusLabel,
        result: nativeCompletion.result,
      });
    }
  }

  private async processObservedCompletion(
    state: ParentState,
    childState: ChildState,
    completion: RecoveredCompletion,
  ): Promise<void> {
    if (!isNoFinalCompletion(completion)) {
      await this.processCompletion(state, childState, completion, completion.completedAt);
      return;
    }
    if (!hasTurnFallback(childState)) {
      this.resumeChild(childState, { scheduleRecovery: false });
      this.recovery.setRecoveryFallback(
        childState,
        completion,
        completion.completedAt ?? Date.now(),
      );
    }
    await this.recovery.reconcileRegisteredChild(childState).catch((error: unknown) => {
      logRecoveryFailure(childState.childThreadId, error);
      return false;
    });
  }

  private async reconcileChildState(childState: ChildState): Promise<boolean> {
    const state = this.parentStates.get(childState.parentThreadId);
    if (!state) {
      return false;
    }
    const { nativeTurnId, nativeTurnState } = childState;
    const isCurrent = () =>
      !childState.terminal &&
      childState.nativeTurnId === nativeTurnId &&
      (childState.nativeTurnState !== "interrupted" || nativeTurnState === "interrupted") &&
      this.childStates.get(childState.runId) === childState &&
      this.isCurrentParent(state);
    const recovery = await this.historyRecovery
      .read(
        {
          childThreadId: childState.childThreadId,
          runId: childState.runId,
          nativeParentThreadId: childState.nativeParentThreadId,
          nativeTurnId,
        },
        {
          isCurrent,
          resumeInterrupted: !childState.terminal,
          initialAssignment: childState.recoverInitialAssignment,
          pendingInitialReceipt: childState.deliveryReceipts.hasUnboundWait(
            childState.childThreadId,
          ),
          recordedCompletion: childState.pendingCompletion,
        },
      )
      .catch((error: unknown) => {
        if (isCurrent()) {
          throw error;
        }
        return undefined;
      });
    if (!recovery || !isCurrent()) {
      return false;
    }
    if (
      recovery.interruptedTurnIds?.size &&
      !awaitsTurnDetails(childState) &&
      (await this.assignments.reconcileInterruption(
        state,
        childState,
        recovery,
        this.submissions.promotedCompletionCustody(state, childState),
      ))
    ) {
      return false;
    }
    if (!isCurrent()) {
      return false;
    }
    if (childState.completionCustody && !childState.completionCustody.isCurrent()) {
      this.unregisterChild(childState);
      return false;
    }
    if (recovery.parentThreadId && recovery.parentThreadId !== childState.nativeParentThreadId) {
      embeddedAgentLog.warn("Codex native subagent parent did not match monitor state", {
        childThreadId: childState.childThreadId,
        expectedParentThreadId: childState.nativeParentThreadId,
        actualParentThreadId: recovery.parentThreadId,
      });
      this.unregisterChild(childState);
      return false;
    }
    if (recovery.agentPath) {
      this.registerAgentPath(state, childState.childThreadId, recovery.agentPath);
    }
    if (
      awaitsTurnDetails(childState) &&
      (recovery.threadState === "active" || recovery.resumable || recovery.interruptedTurnIds?.size)
    ) {
      return false;
    }
    childState.interruptedSuccessorId = recovery.interruptedSuccessorId;
    this.recordRecoveredChildTurn(state, childState, recovery);
    if (recovery.threadState === "active") {
      this.observeActiveChild(childState);
      return false;
    }
    if (recovery.threadState === "other") {
      this.recovery.clearSystemErrorFallback(childState);
    }
    if (recovery.resumable) {
      this.settleResumableChild(state, childState, recovery.nativeTurnId);
      return false;
    }
    const completion = this.processRecoveredCompletion(state, childState, recovery);
    if (completion) {
      await completion;
    }
    return completion !== undefined;
  }

  private processRecoveredCompletion(
    state: ParentState,
    child: ChildState,
    recovery: HistoryCompletion,
  ): Promise<void> | undefined {
    const completion = finalRecoveredCompletion(recovery);
    if (completion) {
      return this.processCompletion(state, child, completion, completion.completedAt);
    }
    const fallback = recovery.completion ?? recovery.fallbackCompletion;
    if (fallback && (fallback.statusLabel === "task_failed" || !hasTurnFallback(child))) {
      this.recovery.setRecoveryFallback(child, fallback, fallback.completedAt ?? Date.now());
    }
    return undefined;
  }

  private recordRecoveredInterruptions(known: KnownChild, recovery: ThreadRecovery): void {
    if (recovery.priorInterruptions || recovery.interruptedTurnIds) {
      const ended = new Set(recovery.priorInterruptions);
      for (const id of recovery.interruptedTurnIds ?? []) {
        ended.add(id);
      }
      for (const id of ended) {
        known.observedTurns.set(id, { state: "interrupted" });
      }
      this.dropEndedTurns(known, ended);
    }
  }

  private recordRecoveredChildTurn(
    state: ParentState,
    child: ChildState,
    recovery: ThreadRecovery,
  ): void {
    const known = this.knownChildren.get(child.childThreadId);
    if (known?.parent === state) {
      this.recordRecoveredInterruptions(known, recovery);
      for (const observed of recovery.observedPendingTurns) {
        const pending = known.pendingTurns.find(
          (candidate) => candidate.turnId === observed.turnId,
        );
        if (pending && !pending.completion && observed.state) {
          pending.state =
            observed.state === "active" && pending !== known.pendingTurns.at(-1)
              ? undefined
              : observed.state;
        }
      }
    }
    const turnId = recovery.nativeTurnId;
    if (!turnId) {
      return;
    }
    if (
      recovery.parentThreadId === child.nativeParentThreadId &&
      child.nativeTurnId &&
      child.nativeTurnId === recovery.confirmedInitialTurnId
    ) {
      child.deliveryReceipts.bindInitialTurn(child.childThreadId, child.runId);
    }
    const observedTurn = Boolean(child.nativeTurnId && child.nativeTurnId !== turnId);
    if (child.nativeTurnId !== turnId) {
      child.nativeTurnId = turnId;
      child.activityWait = undefined;
    }
    child.nativeTurnState = recovery.nativeTurnState;
    if (child.nativeTurnState && child.nativeTurnState !== "active") {
      releaseNativeDirectChild(child);
    }
    const current = this.recordObservedChildTurn(state, child, observedTurn);
    if (current) {
      this.submissions.resumeActivity(current);
    }
  }

  private recordObservedChildTurn(
    state: ParentState,
    child: ChildState,
    observedTurn = false,
  ): ChildState | undefined {
    const known = this.knownChildren.get(child.childThreadId);
    if (!child.nativeTurnId || known?.parent !== state) {
      return child;
    }
    this.assignments.record(state, child);
    const current = matchesAssignedRun(known, child.runId);
    const observed = known.observedTurns.get(child.nativeTurnId);
    if (!observed) {
      known.observedTurns.set(child.nativeTurnId, {
        awaitingInteraction: current && observedTurn ? true : undefined,
        state: child.nativeTurnState,
      });
    } else if (current) {
      observed.state = child.nativeTurnState;
    }
    if (!current) {
      return child;
    }
    known.assignment.nativeTurnId = child.nativeTurnId;
    known.assignment.unanchored = undefined;
    if (observedTurn && known.pendingTurns.length === 0) {
      this.associatePendingChildInteraction(known, child.nativeTurnId);
    }
    this.submissions.observeKnownChild(child.childThreadId);
    return this.admitFollowupChild(known);
  }

  private async processCompletion(
    state: ParentState,
    childState: ChildState,
    completion: CodexNativeSubagentCompletion,
    eventAt: number = Date.now(),
  ): Promise<void> {
    if (childState.terminal) {
      return;
    }
    if (!childState.completionCustody) {
      const custody = this.submissions.promotedCompletionCustody(state, childState);
      if (custody && !custody.isCurrent()) {
        this.unregisterChild(childState);
        return;
      }
      childState.completionCustody = custody?.retain();
    }
    const acceptedCompletion = resolveNativeModelCompletion(childState, completion);
    this.submissions.settleChildInput(
      state,
      childState,
      completion === childState.fallbackCompletion ||
        (childState.cancellationRequested && acceptedCompletion.status === "cancelled")
        ? undefined
        : acceptedCompletion,
    );
    releaseNativeModelExecution(childState);
    childState.terminal = true;
    const known = this.knownChildren.get(childState.childThreadId);
    if (known && matchesAssignedRun(known, childState.runId)) {
      known.assignment.terminal = true;
      known.assignment.unanchored = undefined;
      known.assignment.nativeTurnId = childState.nativeTurnId;
    }
    childState.pendingCompletion = { ...acceptedCompletion, completedAt: eventAt };
    this.recovery.markTerminalThread(childState.childThreadId, state.parentThreadId);
    releaseNativeDirectChild(childState);
    this.recovery.clearRecoveryTimers(childState);
    this.releaseParentThreadIfChildrenSettled(state.parentThreadId);
    this.completionDelivery.applyReceipts(
      state,
      childState.deliveryReceipts.record(
        childState.runId,
        this.knownChildren.get(childState.childThreadId)?.agentPaths ?? [childState.childThreadId],
        acceptedCompletion.result,
      ),
    );
    const delivery = this.completionDelivery.deliverPending(state, childState);
    if (
      known &&
      matchesAssignedRun(known, childState.runId) &&
      known.pendingTurns[0]?.admittedSubmission &&
      this.isCurrentParent(state) &&
      !childState.cancellationRequested
    ) {
      const next = this.admitFollowupChild(known);
      if (next) {
        this.submissions.resumeActivity(next);
      }
    }
    await delivery;
  }

  private resolveChildReceiptOwner(
    state: ParentState,
    childThreadId: string,
  ): CodexNativeSubagentDeliveryReceipts {
    const known = this.knownChildren.get(childThreadId);
    return known?.parent === state ? known.deliveryReceipts : state.deliveryReceipts;
  }

  private canPrepareReceiverChild(state: ParentState, threadId: string): boolean {
    const child = this.knownChildren.get(threadId);
    const previous = child?.parent ?? this.parentStates.get(threadId);
    if (previous === state) {
      return true;
    }
    if (
      !this.isCurrentParent(state) ||
      (child &&
        (!child.assignment.terminal ||
          child.pendingTurns.length > 0 ||
          this.submissions.hasChildCustody(child.parent, threadId)))
    ) {
      return false;
    }
    if (!previous) {
      return true;
    }
    if (
      this.retiredParentStates.has(previous) ||
      !state.requesterSessionKey ||
      previous.requesterSessionKey !== state.requesterSessionKey ||
      !previous.historyOwner ||
      !state.historyOwner ||
      !matchesNativeAssignmentLifecycle(previous.historyOwner, state.historyOwner) ||
      ![...state.owners.values()].some((owner) => owner.completionCustody?.isCurrent())
    ) {
      return false;
    }
    try {
      state.assignmentStore?.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  private prepareReceiverChild(
    state: ParentState,
    threadId: string,
    nativeParentThreadId?: string,
  ): boolean {
    if (!this.canPrepareReceiverChild(state, threadId)) {
      return false;
    }
    const known = this.knownChildren.get(threadId);
    if (!known || known.parent === state) {
      return true;
    }
    if (nativeParentThreadId !== known.nativeParentThreadId) {
      return false;
    }
    known.parent = state;
    for (const agentPath of known.agentPaths) {
      this.registerAgentPath(state, threadId, agentPath);
    }
    return true;
  }

  private childAdmissionCancelled(
    state: ParentState,
    owner?: ParentOwner,
    history = state.historyOwner,
  ): boolean {
    const reservation = this.cancellationReservations.get(state);
    const requestMatches = reservation?.params.acceptsRequest(owner?.requestCustody) === true;
    const generationMatches =
      (owner ? owner.requesterSessionId : history?.sessionId) === reservation?.params.sessionId &&
      (owner ? owner.requesterLifecycleRevision : history?.lifecycleRevision) ===
        reservation?.params.lifecycleRevision;
    if (
      owner?.descendantsCancelled ||
      (reservation?.accepted && generationMatches && requestMatches)
    ) {
      if (reservation) {
        reservation.lateAdmission = true;
      }
      return true;
    }
    return false;
  }

  private dropEndedTurns(known: KnownChild, ended: ReadonlySet<string>): void {
    if (ended.size && known.pendingTurns.length) {
      known.pendingTurns = known.pendingTurns.filter((turn) => {
        if (!ended.has(turn.turnId)) {
          return true;
        }
        releaseCompletionCustody(turn);
        turn.modelSource?.release();
        return false;
      });
      if (known.turnId && ended.has(known.turnId)) {
        known.turnId = known.pendingTurns.at(-1)?.turnId ?? known.assignment.nativeTurnId;
      }
    }
  }

  private reconcileRestoredAssignment(
    state: ParentState,
    registered: ReadonlyMap<string, ChildState>,
    verified: readonly CodexNativeSubagentPendingAssignment[],
    latest: CodexNativeSubagentPendingAssignment,
    observations: readonly NativeTurnObservation[] = [],
  ): void {
    const { childThreadId, runId, nativeTurnId } = latest;
    const known = this.knownChildren.get(childThreadId);
    const child = registered.get(runId);
    if (
      known?.parent !== state ||
      known.nativeParentThreadId !== latest.nativeParentThreadId ||
      (child
        ? child.subscriptionClosed || child.parentThreadId !== state.parentThreadId
        : !known.deliveryReceipts.received(runId))
    ) {
      return;
    }
    const predecessors = new Set(verified.slice(0, -1).map((row) => row.nativeTurnId));
    const ended = new Set<string>();
    for (const { turnId, state: status } of observations) {
      if (status && status !== "active" && predecessors.has(turnId)) {
        known.observedTurns.set(turnId, { state: status });
        ended.add(turnId);
      }
    }
    this.dropEndedTurns(known, ended);
    if (!matchesAssignedRun(known, child?.runId ?? runId)) {
      if (
        !known.assignment.terminal ||
        !verified.some(({ runId: id }) =>
          matchesAssignedRun(known, registered.get(id)?.runId ?? id),
        )
      ) {
        return;
      }
      this.admitChildAssignment(
        known,
        child ?? { runId, nativeTurnId, childThreadId },
        child?.terminal ?? true,
      );
    }
    const turnId = child?.nativeTurnId ?? nativeTurnId;
    if (!turnId || known.pendingTurns.length) {
      return;
    }
    known.turnId = turnId;
    const observed = observations.find((entry) => entry.turnId === turnId)?.state;
    const status = child?.nativeTurnState ?? observed;
    if (status && (status !== "active" || (child && !child.terminal))) {
      if (child) {
        child.nativeTurnState = status;
      }
      known.observedTurns.set(turnId, { ...known.observedTurns.get(turnId), state: status });
    }
  }

  private admitChildAssignment(
    known: KnownChild,
    { runId, nativeTurnId, childThreadId }: NativeSubagentAssignment,
    terminal: boolean,
  ): void {
    const sameRun = matchesAssignedRun(known, runId);
    known.assignment = {
      runId,
      childThreadId,
      nativeTurnId,
      terminal: terminal || (sameRun && known.assignment.terminal),
    };
    if (!sameRun) {
      this.refreshWaitDependency(known.parent, childThreadId);
    }
  }

  private registerChildThread(
    state: ParentState,
    childInput: string | NativeSubagentAssignment,
    options: {
      admitAssignment?: true;
      agentPath?: string;
      directOwner?: ParentOwner;
      nativeParentThreadId?: string;
      completionCustody?: AgentHarnessCompletionCustody;
      historyOwner?: ParentState["historyOwner"];
      observedTurns?: readonly NativeTurnObservation[];
    } = {},
  ): ChildState | undefined {
    const parentThreadId = state.parentThreadId;
    const preparedAssignment = typeof childInput === "string" ? undefined : childInput;
    const childThreadId =
      typeof childInput === "string" ? childInput.trim() : childInput.childThreadId;
    if (!parentThreadId || !childThreadId || this.disposed || state.preparing) {
      return undefined;
    }
    if (this.childAdmissionCancelled(state, options.directOwner, options.historyOwner)) {
      return undefined;
    }
    const claimDirectChild = options.directOwner?.claimDirectChild;
    if (claimDirectChild && this.recovery.isTerminalThread(childThreadId)) {
      return undefined;
    }
    if (
      !preparedAssignment &&
      !this.knownChildren.has(childThreadId) &&
      this.assignments.hasRestoration(state) &&
      state.restoredRunIds?.some(
        (id) => readCodexNativeSubagentRunId(id)?.threadId === childThreadId,
      )
    ) {
      if (options.nativeParentThreadId && options.agentPath) {
        this.assignments.observeWorkerPath(
          state,
          childThreadId,
          options.nativeParentThreadId,
          options.agentPath,
        );
      }
      return undefined;
    }
    if (!preparedAssignment && !this.prepareReceiverChild(state, childThreadId)) {
      return undefined;
    }
    const known = this.knownChildren.get(childThreadId);
    const observedTurns = options.observedTurns ?? [];
    if (known && known.parent !== state) {
      embeddedAgentLog.warn("Ignoring Codex native subagent child reparenting", {
        childThreadId,
        existingParentThreadId: known.parent.parentThreadId,
        attemptedParentThreadId: parentThreadId,
      });
      return undefined;
    }
    const assignment = preparedAssignment ?? {
      runId: known?.assignment.runId ?? codexNativeSubagentRunId(childThreadId),
      childThreadId,
      nativeTurnId: undefined,
    };
    const { runId } = assignment;
    let childState = this.childStates.get(runId);
    if (childState && childState.parentThreadId !== parentThreadId) {
      return undefined;
    }
    if (!childState && known && !preparedAssignment) {
      return undefined;
    }
    if (!childState) {
      this.updateChildThreadOwnership("claim", childThreadId, this.claimChildThread);
      this.releaseClientRetention ??= this.retainClient?.();
      this.retainParentThreadForChild(parentThreadId);
      childState = {
        runId,
        requestCustody: options.directOwner?.requestCustody,
        cancelProcesses: options.directOwner?.cancelChildProcesses,
        nativeTurnId: assignment.nativeTurnId,
        nativeTurnState: observedTurns.find((turn) => turn.turnId === assignment.nativeTurnId)
          ?.state,
        deliveryReceipts: this.resolveChildReceiptOwner(state, childThreadId),
        childThreadId,
        parentThreadId,
        nativeParentThreadId:
          known?.nativeParentThreadId ?? options.nativeParentThreadId ?? parentThreadId,
        agentId: state.agentId,
        historyOwner: options.historyOwner ?? state.historyOwner,
        recoveryAttempt: 0,
        terminal: false,
        settledWithoutCompletion: false,
      };
      this.childStates.set(runId, childState);
      if (
        !known ||
        (!known.assignment.nativeTurnId && assignment.nativeTurnId && observedTurns.length > 0)
      ) {
        this.restoreKnownChild(state, assignment, observedTurns);
      }
    }
    if (known && options.admitAssignment) {
      this.admitChildAssignment(known, assignment, childState.terminal);
    }
    if (
      claimDirectChild &&
      !childState.terminal &&
      !childState.settledWithoutCompletion &&
      !childState.releaseDirectChild
    ) {
      childState.directOwner = options.directOwner;
      childState.requesterTurnRunId = options.directOwner?.requesterTurnRunId;
      childState.requestCustody = options.directOwner?.requestCustody;
      childState.cancelProcesses = options.directOwner?.cancelChildProcesses;
      childState.releaseDirectChild = claimDirectChild(childThreadId);
    }
    childState.completionCustody ??= (
      options.completionCustody ?? options.directOwner?.completionCustody
    )?.retain();
    this.admissionCustody.bindEventSink(childState);
    this.registerAgentPath(state, childThreadId, childThreadId);
    const agentPath = normalizeOptionalString(options.agentPath);
    if (agentPath) {
      this.registerAgentPath(state, childThreadId, agentPath);
    }
    for (const path of this.knownChildren.get(childThreadId)?.agentPaths ?? []) {
      this.registerAgentPath(state, childThreadId, path);
    }
    this.completionDelivery.applyReceipts(
      state,
      childState.deliveryReceipts.track(
        runId,
        this.knownChildren.get(childThreadId)?.agentPaths ?? [childThreadId],
      ),
    );
    const restored = this.knownChildren.get(childThreadId);
    if (restored && !known && options.nativeParentThreadId) {
      restored.nativeParentThreadId = options.nativeParentThreadId;
    }
    if (observedTurns.length > 0 && restored?.parent === state) {
      if (!restored.assignment.terminal && !this.currentChild(childThreadId)) {
        this.registerChildThread(state, restored.assignment, { observedTurns });
      }
      const pendingAdmissions = [...this.admissionCustody.entries];
      for (const [parentTurnId, pending] of pendingAdmissions) {
        const owners = new Set<ParentOwner>();
        for (const entry of pending) {
          if (
            entry.kind !== "interaction" ||
            entry.parentThreadId !== state.parentThreadId ||
            entry.childThreadId !== childThreadId
          ) {
            continue;
          }
          const owner = entry.admittedOwner ?? entry.owner;
          if (owner) {
            owners.add(owner);
          }
        }
        for (const owner of owners) {
          this.drainPendingChildAdmissionEvidence(state, owner, parentTurnId, true);
        }
      }
    }
    this.assignments.record(state, childState);
    this.recovery.scheduleRecoveryPoll(childState);
    return childState;
  }

  private currentChild(threadId: string): ChildState | undefined {
    const runId = this.knownChildren.get(threadId)?.assignment.runId;
    return runId ? this.childStates.get(runId) : undefined;
  }

  async prepareChildApproval(threadId: string, turnId: string) {
    const child = this.currentChild(threadId);
    const parent = this.knownChildren.get(threadId)?.parent;
    if (!child?.directOwner || !parent || child.nativeTurnId !== turnId) {
      return undefined;
    }
    const owner = child.directOwner;
    const isCurrent = () =>
      this.isCurrentParent(parent) &&
      this.currentChild(threadId) === child &&
      child.directOwner === owner &&
      child.nativeTurnId === turnId &&
      !child.terminal &&
      !child.cancellationRequested &&
      !owner.descendantsCancelled;
    await parent.submissionStore?.assertCurrentAsync();
    return isCurrent() ? isCurrent : undefined;
  }

  private isCurrentParent(state: ParentState): boolean {
    return (
      !this.disposed &&
      !this.retiredParentStates.has(state) &&
      this.parentStates.get(state.parentThreadId) === state
    );
  }

  private refreshWaitDependency(state: ParentState, receiverThreadId: string): void {
    if (!this.isCurrentParent(state)) {
      return;
    }
    for (const child of this.childStates.values()) {
      if (child.parentThreadId === state.parentThreadId) {
        this.turnObservation.refreshWaitDependency(child, receiverThreadId);
      }
    }
  }

  private observeNativeChildTurnStart(params: JsonObject): boolean {
    const threadId = readString(params, "threadId");
    const turn = isJsonObject(params.turn) ? params.turn : undefined;
    const turnId = readString(turn, "id");
    const known = threadId ? this.knownChildren.get(threadId) : undefined;
    if (
      !threadId ||
      !turnId ||
      !known ||
      this.parentStates.get(known.parent.parentThreadId) !== known.parent
    ) {
      return true;
    }
    let previous = this.currentChild(threadId);
    if (!previous && !known.assignment.terminal) {
      previous = this.registerChildThread(known.parent, known.assignment);
    }
    const pending = known.pendingTurns.find((candidate) => candidate.turnId === turnId);
    if (
      known.observedTurns.has(turnId) &&
      (known.turnId !== turnId ||
        known.assignment.terminal ||
        pending ||
        previous?.nativeTurnState !== undefined)
    ) {
      return false;
    }
    if (pending && !pending.completion) {
      pending.state = "active";
    }
    const observedTurn = !known.observedTurns.has(turnId);
    const startsPendingTurn =
      !pending &&
      !(
        previous?.cancellationRequested &&
        !previous.nativeTurnId &&
        !previous.terminal &&
        known.pendingTurns.length === 0
      ) &&
      (known.pendingTurns.length > 0 ||
        known.assignment.unanchored ||
        !previous ||
        known.assignment.terminal ||
        previous.terminal ||
        previous.nativeTurnState === "completed" ||
        previous.nativeTurnState === "failed" ||
        (previous.nativeTurnId && previous.nativeTurnId !== turnId));
    if (observedTurn) {
      known.observedTurns.set(
        turnId,
        startsPendingTurn ? { awaitingInteraction: true, state: "active" } : { state: "active" },
      );
    }
    if (startsPendingTurn) {
      const position = this.submissions.pendingStartIndex(known, turnId);
      const previousPending = known.pendingTurns.at(-1);
      if (position === known.pendingTurns.length && previousPending?.state === "active") {
        previousPending.state = undefined;
      }
      known.pendingTurns.splice(position, 0, { turnId, state: "active" });
      if (
        !previousPending &&
        previous &&
        !known.assignment.terminal &&
        !previous.terminal &&
        (!previous.nativeTurnState || previous.nativeTurnState === "active")
      ) {
        previous.nativeTurnState = undefined;
        previous.activityWait = undefined;
        releaseNativeDirectChild(previous);
        this.turnObservation.markActivityUnknown(previous);
      }
      this.completionDelivery.applyReceipts(
        known.parent,
        known.deliveryReceipts.track(codexNativeSubagentRunId(threadId, turnId), known.agentPaths),
      );
    }
    known.turnId = known.pendingTurns.at(-1)?.turnId ?? turnId;
    if (previous && !previous.terminal && known.pendingTurns.length === 0) {
      previous.nativeTurnId = turnId;
      known.assignment.nativeTurnId = turnId;
      known.assignment.unanchored = undefined;
      previous.nativeTurnState = "active";
      this.assignments.record(known.parent, previous);
      if (previous.modelExecution && !previous.modelExecution.executionOwner.turnId) {
        previous.modelExecution.bindTurn(turnId);
      }
      this.cancellationTurnWaiters.get(previous)?.();
    }
    if (observedTurn) {
      this.associatePendingChildInteraction(known, turnId);
    }
    this.admitFollowupChild(known);
    const startedChild = this.currentChild(threadId);
    if (startedChild && !known.pendingTurns.some((candidate) => candidate.turnId === turnId)) {
      this.completionDelivery.reset(startedChild);
      this.resumeChild(startedChild);
    }
    return true;
  }

  private associatePendingChildInteraction(known: KnownChild, nativeTurnId: string): void {
    associateNativeChildInteraction(
      known,
      nativeTurnId,
      this.admissionCustody.entries,
      (owner, turnId) => this.drainPendingChildAdmissionEvidence(known.parent, owner, turnId),
    );
  }

  private observeParentInteraction(
    state: ParentState,
    owner: ParentOwner | undefined,
    threadId: string,
    agentPath?: string,
    interaction: {
      parentTurnId?: string;
      itemId?: string;
      modelSourceTurnId?: string;
      modelOwner?: ParentOwner;
    } = {},
  ): void {
    this.prepareReceiverChild(state, threadId);
    const known = this.knownChildren.get(threadId);
    const admissionOwner = owner ?? interaction.modelOwner;
    const unqualified =
      admissionOwner?.unqualifiedModelExecution &&
      !admissionOwner.modelExecutionSettled &&
      !admissionOwner.modelExecutionCancelled;
    if ((known && known.parent !== state) || (!known && !unqualified)) {
      return;
    }
    if (known && interaction.modelOwner?.nativeInputConfiguration) {
      known.configurationQualification = interaction.modelOwner.configurationQualification;
    }
    if (known && agentPath) {
      this.registerAgentPath(state, threadId, agentPath);
    }
    const parentTurnId = interaction.parentTurnId ?? admissionOwner?.turnId;
    this.admissionCustody.buffer(parentTurnId, {
      kind: "interaction",
      parentThreadId: state.parentThreadId,
      childThreadId: threadId,
      ...(agentPath ? { agentPath } : {}),
      ...(interaction.itemId ? { itemId: interaction.itemId } : {}),
      ...(interaction.modelSourceTurnId
        ? { modelSourceTurnId: interaction.modelSourceTurnId }
        : {}),
      ...(owner ? { owner } : {}),
      ...(interaction.modelOwner ? { modelOwner: interaction.modelOwner } : {}),
    });
    if (!known && unqualified) {
      admissionOwner.onDirectChildAccepted?.();
    }
    if (admissionOwner && parentTurnId) {
      this.drainPendingChildAdmissionEvidence(state, admissionOwner, parentTurnId, true);
    }
  }

  private async handoffInterruptedChild(
    known: KnownChild,
    interrupted: ChildState,
    pending: KnownChild["pendingTurns"][number],
  ): Promise<void> {
    const threadId = interrupted.childThreadId;
    pending.reconcilingInterruption = true;
    try {
      if (interrupted.recoveryInFlight) {
        await interrupted.recoveryInFlight;
      }
      const hadCompletion = Boolean(pending.completion);
      await this.recovery.reconcileRegisteredChild(interrupted);
      if (
        !hadCompletion &&
        pending.completion &&
        interrupted.nativeTurnState === "interrupted" &&
        interrupted.interruptedSuccessorId !== pending.turnId
      ) {
        await this.recovery.reconcileRegisteredChild(interrupted);
      }
      if (
        this.currentChild(threadId) !== interrupted ||
        this.knownChildren.get(threadId) !== known ||
        !this.isCurrentParent(known.parent) ||
        known.pendingTurns[0] !== pending ||
        interrupted.terminal ||
        interrupted.cancellationRequested ||
        interrupted.nativeTurnState !== "interrupted" ||
        interrupted.interruptedSuccessorId !== pending.turnId
      ) {
        return;
      }
      await this.childCloses.retireChild(known.parent, interrupted);
      if (!interrupted.terminal || this.knownChildren.get(threadId) !== known) {
        return;
      }
      this.completionDelivery.applyReceipts(
        known.parent,
        known.deliveryReceipts.resumeAssignment(
          codexNativeSubagentRunId(threadId, pending.turnId),
          [interrupted.runId],
        ),
      );
      const next = this.admitFollowupChild(known);
      if (next) {
        this.submissions.resumeActivity(next);
      }
    } finally {
      pending.reconcilingInterruption = undefined;
    }
  }

  private admitFollowupChild(
    known: KnownChild,
    owner?: ParentOwner,
    verifiedTurnId?: string,
  ): ChildState | undefined {
    const threadId = known.assignment.childThreadId;
    if (
      this.parentStates.get(known.parent.parentThreadId) !== known.parent ||
      this.retiredParentStates.has(known.parent)
    ) {
      return undefined;
    }
    let child = this.currentChild(threadId);
    if (!child && !known.assignment.terminal) {
      return undefined;
    }
    let claimOwner = owner;
    let transitioned = false;
    while (known.pendingTurns.length > 0) {
      const pending = known.pendingTurns[0]!;
      if (
        child?.cancellationRequested ||
        (pending.turnId !== verifiedTurnId &&
          this.submissions.hasEarlierReceipt(known, pending.turnId)) ||
        (pending.completion && this.cancellationReservations.get(known.parent)?.accepted)
      ) {
        return undefined;
      }
      if (
        child?.nativeTurnState === "interrupted" &&
        !child.terminal &&
        this.submissions.hasSubmission(threadId, pending.turnId)
      ) {
        if (pending.admittedSubmission && !pending.reconcilingInterruption) {
          const finish = this.submissions.beginHandoff(known.parent, pending.admittedSubmission);
          if (finish) {
            void this.handoffInterruptedChild(known, child, pending)
              .finally(finish)
              .catch((error: unknown) => logRecoveryFailure(threadId, error));
          }
        }
        return undefined;
      }
      const currentTurnId = child?.nativeTurnId;
      const recoveredIndex = currentTurnId
        ? known.pendingTurns.findIndex((candidate) => candidate.turnId === currentTurnId)
        : -1;
      if (
        child &&
        !child.terminal &&
        !known.assignment.terminal &&
        (recoveredIndex >= 0 || child.nativeTurnState === "interrupted")
      ) {
        let continuationCount = Math.max(1, recoveredIndex + 1);
        if (recoveredIndex < 0) {
          while (
            continuationCount < known.pendingTurns.length &&
            known.pendingTurns[continuationCount - 1]?.state === "interrupted" &&
            !this.submissions.hasSubmission(threadId, known.pendingTurns[continuationCount]!.turnId)
          ) {
            continuationCount += 1;
          }
        }
        const resumed = known.pendingTurns[continuationCount - 1]!;
        const resumedOwner = resumed.modelSource?.owner ?? resumed.admittedOwner;
        if (this.childAdmissionCancelled(known.parent, resumedOwner)) {
          return undefined;
        }
        const continuations = known.pendingTurns.splice(0, continuationCount);
        child.requesterTurnRunId = resumedOwner?.requesterTurnRunId;
        child.requestCustody = resumedOwner?.requestCustody;
        child.cancelProcesses = resumedOwner?.cancelChildProcesses;
        child.cancellationRequested = undefined;
        child.terminalHandling = undefined;
        child.completionCustody ??= resumed.completionCustody?.retain();
        continuations.forEach(releaseCompletionCustody);
        if (recoveredIndex < 0) {
          child.nativeTurnId = resumed.turnId;
          child.nativeTurnState = resumed.state;
          child.activityWait = undefined;
        }
        claimOwner = resumed.admittedOwner;
        transferQueuedModelExecution(child, resumed);
        for (const continuation of continuations) {
          continuation.modelSource?.release();
        }
        transitioned = true;
        this.completionDelivery.applyReceipts(
          known.parent,
          known.deliveryReceipts.resumeAssignment(
            child.runId,
            continuations.map((turn) => codexNativeSubagentRunId(threadId, turn.turnId)),
          ),
        );
        continue;
      }
      if (child && !child.terminal && !known.assignment.terminal) {
        if (pending.completion || pending.reconcilingInterruption) {
          return undefined;
        }
        if (child.nativeTurnState !== "completed" && child.nativeTurnState !== "failed") {
          child.nativeTurnState = undefined;
          return undefined;
        }
      }
      if (!pending.admittedOwner && !pending.admittedSubmission && !pending.modelSource) {
        return undefined;
      }
      const pendingOwner = pending.modelSource?.owner ?? pending.admittedOwner;
      if (this.childAdmissionCancelled(known.parent, pendingOwner)) {
        return undefined;
      }
      const runId = codexNativeSubagentRunId(threadId, pending.turnId);
      child = this.registerChildThread(
        known.parent,
        { runId, childThreadId: threadId, nativeTurnId: pending.turnId },
        {
          admitAssignment: true,
          completionCustody: pending.completionCustody,
        },
      );
      if (!child) {
        return undefined;
      }
      child.nativeTurnId = pending.turnId;
      child.nativeTurnState = pending.state;
      child.requesterTurnRunId = pendingOwner?.requesterTurnRunId;
      child.requestCustody = pendingOwner?.requestCustody;
      child.cancelProcesses = pendingOwner?.cancelChildProcesses;
      transferQueuedModelExecution(child, pending);
      claimOwner = pending.admittedOwner;
      transitioned = true;
      this.submissions.transferQueued(known.parent, pending);
      known.pendingTurns.shift();
      releaseCompletionCustody(pending);
      known.turnId = known.pendingTurns.at(-1)?.turnId ?? child.nativeTurnId;
      if (pending.completion && !child.terminal) {
        void this.processNotification(pending.completion, pending.completionSource ?? "full").catch(
          (error: unknown) => logRecoveryFailure(threadId, error),
        );
        return undefined;
      }
    }
    if (!child || child.terminal || known.assignment.terminal || !child.nativeTurnId) {
      return undefined;
    }
    this.assignments.record(known.parent, child);
    known.assignment.nativeTurnId = child.nativeTurnId;
    known.turnId = child.nativeTurnId;
    if (child.nativeTurnState !== "active") {
      return child;
    }
    const currentInteraction = [...this.admissionCustody.entries.values()]
      .flat()
      .findLast(
        (evidence) =>
          evidence.kind === "interaction" &&
          evidence.parentThreadId === known.parent.parentThreadId &&
          evidence.childThreadId === threadId &&
          !evidence.nativeTurnId &&
          evidence.owner &&
          [...known.parent.owners.values()].includes(evidence.owner),
      );
    if (currentInteraction?.kind === "interaction" && currentInteraction.owner) {
      claimOwner = currentInteraction.owner;
    }
    if (claimOwner && [...known.parent.owners.values()].includes(claimOwner)) {
      if (this.childAdmissionCancelled(known.parent, claimOwner)) {
        return undefined;
      }
      child.requesterTurnRunId = claimOwner.requesterTurnRunId;
      child.requestCustody = claimOwner.requestCustody;
      child.cancelProcesses = claimOwner.cancelChildProcesses;
      child.completionCustody ??= claimOwner.completionCustody?.retain();
      if (child.directOwner !== claimOwner) {
        releaseNativeDirectChild(child);
        child.directOwner = claimOwner;
        child.releaseDirectChild = claimOwner.claimDirectChild?.(child.childThreadId);
      }
      if (!transitioned) {
        claimOwner.onDirectChildAccepted?.();
      }
    }
    this.observeActiveChild(child);
    this.admissionCustody.bindEventSink(child);
    return child;
  }

  private resolveParentOwner(
    state: ParentState,
    turnIdInput: string | undefined,
    nativeParentThreadId = state.parentThreadId,
  ): ParentOwner | undefined {
    return resolveNativeModelParentOwner(
      state,
      turnIdInput,
      nativeParentThreadId,
      this.childStates,
      this.knownChildren,
    );
  }

  private resolveNativeParentState(threadId: string): ParentState | undefined {
    return this.parentStates.get(threadId) ?? this.knownChildren.get(threadId)?.parent;
  }

  private drainPendingChildAdmissionEvidence(
    state: ParentState,
    owner: ParentOwner,
    turnId: string,
    observeActivity = false,
  ): void {
    drainNativeChildModelAdmissions(state, owner, turnId, observeActivity, {
      admissions: this.admissionCustody.entries,
      replaceAdmissions: (parentTurnId, remaining) =>
        this.admissionCustody.replace(parentTurnId, remaining),
      knownChildren: this.knownChildren,
      isCurrent: (parent) =>
        this.parentStates.get(parent.parentThreadId) === parent &&
        !this.retiredParentStates.has(parent),
      currentChild: (threadId) => this.currentChild(threadId),
      registerAgentPath: (parent, threadId, path) => this.registerAgentPath(parent, threadId, path),
      registerChildThread: (parent, threadId, options) =>
        this.registerChildThread(parent, threadId, options),
      admitFollowupChild: (known, admittedOwner) => this.admitFollowupChild(known, admittedOwner),
      observeActivity: (child) =>
        this.turnObservation.emitChildTaskActivity(
          {
            method: "turn/started",
            params: { threadId: child.childThreadId, turn: { id: child.nativeTurnId! } },
          },
          child,
        ),
    });
  }

  private clearUnconsumablePendingChildAdmissionEvidence(): void {
    this.admissionCustody.prune((state) => this.retiredParentStates.has(state));
  }

  private removePendingSpawnAdmissionEvidenceForChild(childThreadId: string): void {
    this.admissionCustody.retainOnly(
      (evidence) => evidence.childThreadId !== childThreadId || evidence.kind === "interaction",
    );
  }

  private readSampledFinalAnswers(state: ParentState): Promise<void> | undefined {
    const inFlight = this.sampledFinalAnswerReads.get(state);
    if (
      inFlight ||
      !state.localCodexHome ||
      state.owners.size > 0 ||
      this.parentThreadRetentions.has(state.parentThreadId)
    ) {
      return inFlight;
    }
    const children = [...this.childStates.values()].filter(
      (child) =>
        child.pendingCompletion &&
        child.pendingCompletion !== child.sampledCompletion &&
        child.nativeParentThreadId === state.parentThreadId &&
        this.knownChildren.get(child.childThreadId)?.parent === state,
    );
    if (children.length === 0) {
      return undefined;
    }
    for (const child of children) {
      child.sampledCompletion = child.pendingCompletion;
    }
    const read = this.observeSampledFinalAnswers(state, children, state.localCodexHome)
      .catch((error: unknown) => logRecoveryFailure(state.parentThreadId, error))
      .finally(() => this.sampledFinalAnswerReads.delete(state));
    this.sampledFinalAnswerReads.set(state, read);
    return read;
  }

  private async observeSampledFinalAnswers(
    state: ParentState,
    children: readonly ChildState[],
    localCodexHome: string,
  ): Promise<void> {
    const rolloutPath = await this.historyRecovery.readRolloutPath(state.parentThreadId);
    if (!rolloutPath) {
      return;
    }
    const agentPaths = new Set(
      children.flatMap((child) => [
        ...(this.knownChildren.get(child.childThreadId)?.agentPaths ?? []),
      ]),
    );
    const receipts = await readCodexNativeSampledFinalAnswers({
      rolloutPath,
      localCodexHome,
      threadId: state.parentThreadId,
      agentPaths,
      turnIds: state.ownedTurnIds ?? new Set(),
    });
    const received = children.filter((child) => {
      const paths = this.knownChildren.get(child.childThreadId)?.agentPaths;
      child.deliveryReceipts.observe(receipts.filter(({ agentPath }) => paths?.has(agentPath)));
      return child.deliveryReceipts.received(child.runId);
    });
    this.completionDelivery.applyReceipts(
      state,
      received.map((child) => child.runId),
    );
  }

  private registerAgentPath(state: ParentState, childThreadId: string, agentPath: string): void {
    this.completionDelivery.applyReceipts(
      state,
      registerCodexNativeSubagentReceiptAlias({
        state,
        childThreadId,
        agentPath,
        known: this.knownChildren.get(childThreadId),
        aliases: this.childThreadIdsByAgentPath,
      }),
    );
  }

  private unregisterChild(
    childState: ChildState,
    options: { retainSubscription?: boolean } = {},
  ): void {
    releaseNativeDirectChild(childState);
    releaseNativeModelExecution(childState);
    const known = this.knownChildren.get(childState.childThreadId);
    if (
      childState.terminal &&
      !childState.subscriptionClosed &&
      options.retainSubscription !== false &&
      !this.disposed &&
      known?.parent.parentThreadId === childState.parentThreadId &&
      matchesAssignedRun(known, childState.runId)
    ) {
      this.updateChildThreadOwnership("retain", childState.childThreadId, this.retainChildThread);
    }
    this.recovery.clearRecoveryTimers(childState);
    this.completionDelivery.release(childState);
    if (this.childStates.get(childState.runId) === childState) {
      this.childStates.delete(childState.runId);
    }
    this.releaseParentThreadIfChildrenSettled(childState.parentThreadId);
    this.releaseClientRetentionIfIdle();
    const state = this.parentStates.get(childState.parentThreadId);
    if (state) {
      this.submissions.settleChild(state, childState);
      this.assignments.settle(state, childState);
      this.pruneParentIfUnused(state);
    }
    if (known && known.parent !== state) {
      this.pruneParentIfUnused(known.parent);
    }
  }

  private rejectPendingDirectChild(
    state: ParentState,
    childThreadId: string,
    reason: string,
  ): void {
    if (
      [...this.admissionCustody.entries.values()]
        .flat()
        .some(
          (evidence) =>
            evidence.kind === "interaction" &&
            evidence.parentThreadId === state.parentThreadId &&
            evidence.childThreadId === childThreadId,
        )
    ) {
      return;
    }
    for (const owner of state.owners.values()) {
      owner.rejectPendingDirectChild?.(childThreadId, reason);
    }
  }

  private updateChildThreadOwnership(
    operation: "claim" | "retain" | "release",
    childThreadId: string,
    update: ((threadId: string) => Promise<unknown>) | undefined,
  ): void {
    if (!update) {
      return;
    }
    void update(childThreadId).catch((error: unknown) => {
      embeddedAgentLog.warn("Failed to update Codex native subagent thread ownership", {
        operation,
        childThreadId,
        error: formatErrorMessage(error),
      });
    });
  }

  private releaseClientRetentionIfIdle(): void {
    if (
      [...this.childStates.values()].some(
        (childState) => !childState.terminal && !childState.settledWithoutCompletion,
      )
    ) {
      return;
    }
    this.releaseRetainedClient();
  }

  private releaseRetainedClient(): void {
    const release = this.releaseClientRetention;
    this.releaseClientRetention = undefined;
    release?.();
  }

  private hasParentWork(state: ParentState): boolean {
    if (this.cancellationReservations.has(state)) {
      return true;
    }
    if (
      state.modelSourceReferences ||
      (state.pendingRegistrations?.size &&
        !this.disposed &&
        !this.retiredParentStates.has(state)) ||
      this.assignments.hasWrites(state) ||
      this.assignments.hasRestoration(state) ||
      this.submissions.hasCustody(state) ||
      state.owners.size > 0 ||
      this.childCloses.hasPending(state) ||
      this.hasChildrenForParent(state.parentThreadId)
    ) {
      return true;
    }
    for (const known of this.knownChildren.values()) {
      if (known.parent === state && this.currentChild(known.assignment.childThreadId)) {
        return true;
      }
    }
    return false;
  }

  private retainParentThreadForChild(parentThreadId: string): void {
    if (this.parentThreadRetentions.has(parentThreadId)) {
      return;
    }
    const releaseParentThread = this.retainParentThread?.(parentThreadId);
    if (releaseParentThread) {
      this.parentThreadRetentions.set(parentThreadId, releaseParentThread);
    }
  }

  private releaseParentThreadIfChildrenSettled(parentThreadId: string): void {
    for (const childState of this.childStates.values()) {
      if (
        childState.parentThreadId === parentThreadId &&
        !childState.terminal &&
        !childState.settledWithoutCompletion
      ) {
        return;
      }
    }
    const releaseParentThread = this.parentThreadRetentions.get(parentThreadId);
    if (!releaseParentThread) {
      return;
    }
    this.parentThreadRetentions.delete(parentThreadId);
    releaseParentThread();
    const state = this.parentStates.get(parentThreadId);
    if (state) {
      this.completionDelivery.deliverDetached(state);
    }
  }

  private hasChildrenForParent(parentThreadId: string): boolean {
    for (const childState of this.childStates.values()) {
      if (childState.parentThreadId === parentThreadId) {
        return true;
      }
    }
    return false;
  }

  private pruneParentIfUnused(source: ParentState): void {
    if (this.parentStates.get(source.parentThreadId) !== source) {
      return;
    }
    const states = listNativeRequesterParents(this.parentStates, source);
    if (states.some((state) => this.hasParentWork(state))) {
      return;
    }
    for (const state of states) {
      this.assignments.retire(state);
      this.submissions.retire(state);
      this.childCloses.clear(state);
      this.recovery.clearTerminalThreadsForParent(state.parentThreadId);
      this.parentStates.delete(state.parentThreadId);
      state.submissionStore?.release?.();
      for (const [threadId, known] of this.knownChildren) {
        if (known.parent === state) {
          this.childCloses.retireReceiver(known, () =>
            this.updateChildThreadOwnership("release", threadId, this.releaseChildThread),
          );
          this.retiredChildren.retire(state.parentThreadId, known, threadId);
          this.knownChildren.delete(threadId);
          known.pendingTurns.forEach(releaseCompletionCustody);
        }
      }
    }
  }

  private restoreKnownChild(
    state: ParentState,
    assignment: NativeSubagentAssignment,
    observedTurns: readonly NativeTurnObservation[] = [],
  ): void {
    const currentIndex = observedTurns.findIndex((turn) => turn.turnId === assignment.nativeTurnId);
    const pendingTurns: KnownChild["pendingTurns"] = observedTurns
      .filter((turn, index) => index > currentIndex && turn.turnId !== assignment.nativeTurnId)
      .map((turn, index, turns) => ({
        turnId: turn.turnId,
        state: turn.state === "active" && index < turns.length - 1 ? undefined : turn.state,
      }));
    const previous = this.knownChildren.get(assignment.childThreadId);
    const previousRunId = previous?.assignment.runId;
    const retainedPending = previous?.pendingTurns.filter((pending) => pending.modelSource) ?? [];
    for (const retained of retainedPending) {
      const recovered = pendingTurns.find((pending) => pending.turnId === retained.turnId);
      if (recovered) {
        recovered.modelSource = retained.modelSource;
        recovered.completionCustody = retained.completionCustody;
        retained.completionCustody = undefined;
      } else {
        pendingTurns.push(retained);
      }
    }
    for (const pending of previous?.pendingTurns ?? []) {
      if (!pendingTurns.includes(pending)) {
        releaseCompletionCustody(pending);
      }
    }
    this.knownChildren.set(assignment.childThreadId, {
      configurationQualification: previous?.configurationQualification,
      parent: state,
      nativeParentThreadId:
        this.childStates.get(assignment.runId)?.nativeParentThreadId ?? state.parentThreadId,
      deliveryReceipts: this.resolveChildReceiptOwner(state, assignment.childThreadId),
      assignment: {
        ...assignment,
        terminal: false,
      },
      turnId: pendingTurns.at(-1)?.turnId ?? assignment.nativeTurnId,
      observedTurns: new Map(
        [
          ...new Set(
            [assignment.nativeTurnId, ...observedTurns.map((turn) => turn.turnId)].filter(
              (id): id is string => Boolean(id),
            ),
          ),
        ].map((turnId) => [
          turnId,
          {
            ...(pendingTurns.some((turn) => turn.turnId === turnId)
              ? { awaitingInteraction: true as const }
              : {}),
            state: observedTurns.find((turn) => turn.turnId === turnId)?.state,
          },
        ]),
      ),
      pendingTurns,
      agentPaths:
        this.knownChildren.get(assignment.childThreadId)?.agentPaths ??
        new Set([assignment.childThreadId]),
    });
    if (previousRunId !== assignment.runId) {
      this.refreshWaitDependency(state, assignment.childThreadId);
    }
  }
}

export const codexNativeSubagentMonitorRuntime = createCodexNativeSubagentMonitorRuntime(Monitor);
