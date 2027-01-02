import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError as createSupersededError,
  isAgentRunRestartAbortReason,
  isAgentRunSupersededAbortReason,
} from "../agents/run-termination.js";
import type { ReplyFollowupAdmissionBarrierTimeoutPolicy } from "../auto-reply/reply/reply-dispatcher.types.js";
import type * as replyRunSettle from "../auto-reply/reply/reply-run-finalization-lease.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import { registerTurnObjectOwner, settleTurnObjectOwner } from "../infra/turn-object-census.js";
import { markDiagnosticRunProgress } from "../logging/diagnostic-run-activity.js";
import { diagnosticLogger as diag } from "../logging/diagnostic-runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  initialReplyOperationState,
  replyOperationWaitReasons,
  startReplyInput,
  transitionReplyOperation,
  type ReplyOperationEvent,
  type ReplyOperationResult,
} from "./reply-operation-state.js";
import { noteReplyOperationSourceReply } from "./reply-operation-steered-input.js";
import {
  flushReplyOperationAfterClear,
  registerFollowupAdmissionBarrier,
  startReplyOperationSuccessorBarriers,
  updateFollowupAdmissionSessionId,
  updateSuccessorAdmissionSessionId,
} from "./session-controller.barriers.js";
import {
  type ReplyBackendCancelReason,
  type ReplyOperation,
  sessionControllerOperationState,
  type LiveSessionControllerOperation,
} from "./session-controller.contracts.js";
import { createReplyOperationExecutionCustody } from "./session-controller.execution-custody.js";
import {
  releaseSessionControllerOperation,
  bindSessionControllerTarget,
  captureSessionTarget,
} from "./session-controller.lifecycle.js";
import {
  prepareReplyOperationAdmission,
  installReplyOperationAdmission,
  adoptReplyOperationController,
  type CreateReplyOperationParams,
} from "./session-controller.operation-admission.js";
import { createReplyOperationRecovery } from "./session-controller.operation-recovery.js";
import { noteSteeredReplyInput } from "./session-controller.original-reply.js";
import {
  clearReplyRunState,
  evictReplyOperationByOperation,
  getAttachedBackend,
  getOperationBackendRunIds,
  hasReplyOperationExecutionStarted,
  isReplyOperationAbortable,
  addSessionControllerEntryAlias,
  operationsByUpstreamAbortSignal,
  producerCompletionByOperation,
  prepareReplyRunKeyUpdate,
  recordOperationBackendRunId,
  getSessionControllerEntry,
  resolveReplyOperationAgentId,
  runAfterReplyOperationClear,
} from "./session-controller.state.js";
import {
  backendReadyByOperation,
  lifecycleAdmissionByOperation,
} from "./session-controller.storage.js";
import { createTerminalProducerFenceRegistry } from "./session-controller.terminal-producer-fences.js";
import { createReplyOperationToolAuthority } from "./session-controller.tool-authority.js";
import {
  logReplyWatchdog,
  type ReplyWatchdogCleanupFacts,
} from "./session-controller.watchdog-step.js";
import {
  createSessionControllerWatchdog,
  type SessionWatchdogWait,
} from "./session-controller.watchdog.js";

type ReplyOperationAbortCode = Extract<ReplyOperationResult, { kind: "aborted" }>["code"];

export function createReplyOperation(params: CreateReplyOperationParams): ReplyOperation {
  const admitted = prepareReplyOperationAdmission(params);
  const { sessionKey, sessionId } = admitted;
  let owner = admitted.owner;
  const controller = new AbortController();
  let currentSessionKey = sessionKey;
  let currentSessionId = sessionId;
  let currentAgentId = resolveReplyOperationAgentId(
    sessionKey,
    params.agentId ?? admitted.owner.target?.agentId,
  );
  let state = initialReplyOperationState();
  const completedResult = { kind: "completed" } as const;
  let staleExpiryReason: replyRunSettle.ReplyOperationStaleReason | undefined;
  let terminalRecovery = false;
  let acceptedSteeredInboundAudio = false;
  let sourceReply = startReplyInput();
  const sourceReplyListeners = new Set<() => void>();
  const ended = () => state.result !== null || state.phase === "yielded";
  const settledResult = (): ReplyOperationResult =>
    state.phase === "yielded" ? { kind: "yielded" } : { kind: "completed" };
  const toolAuthority = createReplyOperationToolAuthority({
    isOpen: () => !ended(),
    readOperation: () => operation,
    readOwner: () => owner,
  });
  let backendReady = createDeferredCore();
  let backendReadinessHeld = false;
  const notifyBackendReady = () => {
    if (!backendReadinessHeld && state.phase === "running" && owner.attachment?.backend) {
      backendReady.resolve();
    }
  };
  const ownerSettlement = createDeferredCore();
  const producerCompletion = createDeferredCore<unknown>();
  let producerError: unknown;
  const executionCustody = createReplyOperationExecutionCustody();
  let completionTimeout: number | ReplyFollowupAdmissionBarrierTimeoutPolicy | undefined;
  let ownerCompletionBarrier: Promise<void> | undefined;
  let ownerSettled = false;
  let installed = false;
  let cleanupPreservesOutcome = false;
  const executionCleanups = new Set<() => Promise<void>>();
  const terminalProducerFences = createTerminalProducerFenceRegistry(() => ownerSettled);
  let lastCleanup: Pick<ReplyWatchdogCleanupFacts, "cleanup" | "cleanupFailures"> = {
    cleanupFailures: 0,
  };
  let phaseWait: SessionWatchdogWait | undefined;
  const finishOwner = () => {
    if (ownerSettled) {
      return;
    }
    ownerSettled = true;
    if (operationsByUpstreamAbortSignal.get(operation.abortSignal) === operation) {
      operationsByUpstreamAbortSignal.delete(operation.abortSignal);
    }
    if (
      upstreamAbortSignal &&
      operationsByUpstreamAbortSignal.get(upstreamAbortSignal) === operation
    ) {
      operationsByUpstreamAbortSignal.delete(upstreamAbortSignal);
    }
    settleTurnObjectOwner(
      operation,
      state.result?.kind === "aborted" || controller.signal.aborted
        ? "aborted"
        : state.result?.kind === "failed" || producerError !== undefined
          ? "error"
          : "ok",
    );
    watchdog.close();
    toolAuthority.releaseSnapshot();
    const admission = lifecycleAdmissionByOperation.get(operation);
    if (admission) {
      lifecycleAdmissionByOperation.set(operation, {
        databaseIdentity: admission.databaseIdentity,
      });
    }
    ownerSettlement.resolve(undefined);
    releaseSessionControllerOperation(operation);
  };
  const settleOwner = (): void => {
    const pending = ownerCompletionBarrier;
    if (!pending) {
      finishOwner();
      return;
    }
    void pending.then(() => {
      if (pending !== ownerCompletionBarrier) {
        settleOwner();
        return;
      }
      finishOwner();
    });
  };
  const startedAtMs = Date.now();
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  let lastActivityAtMs = startedAtMs;
  const upstreamAbortSignal = params.upstreamAbortSignal;
  let upstreamAbortHandler: (() => void) | undefined;
  const detachUpstreamAbort = () => {
    if (!upstreamAbortHandler) {
      return;
    }
    upstreamAbortSignal?.removeEventListener("abort", upstreamAbortHandler);
    upstreamAbortHandler = undefined;
  };
  const ownedSessionIds = new Set([sessionId]);
  const usesSession = (candidateSessionId: string) => candidateSessionId === currentSessionId;
  const recordActivity = () => {
    lastActivityAtMs = Date.now();
    watchdog.progress("transport");
  };

  const markProgress = (reason: string) => {
    watchdog.progress("transport", reason);
    markDiagnosticRunProgress({
      sessionId: currentSessionId,
      sessionKey: currentSessionKey,
      reason,
    });
  };

  const apply = (event: ReplyOperationEvent) => {
    const transition = transitionReplyOperation(state, event);
    const changedProgress =
      (state.phase === "waiting_for_global_lane") !==
        (transition.state.phase === "waiting_for_global_lane") ||
      state.result !== transition.state.result;
    if (
      !backendReadinessHeld &&
      state.phase === "running" &&
      (transition.state.phase === "memory_flushing" ||
        transition.state.phase === "preflight_compacting") &&
      owner.attachment?.backend
    ) {
      backendReady = createDeferredCore();
      backendReadyByOperation.set(operation, backendReady);
    }
    state = transition.state;
    if (installed && changedProgress) {
      notifyGatewayWorkMetricsChanged(owner.aliases);
    }
    notifyBackendReady();
    for (const effect of transition.effects) {
      if (effect === "activity") {
        recordActivity();
      } else {
        phaseWait?.close();
        phaseWait = undefined;
        if (effect === "maintenance-wait" || effect === "lane-wait") {
          const phase = state.phase;
          phaseWait = watchdog.beginWait({
            kind: effect === "maintenance-wait" ? "deferred_maintenance" : "global_capacity",
            isCurrent: () => owner.active === operation && !state.result && state.phase === phase,
          });
        } else {
          watchdog.progress("semantic", replyOperationWaitReasons[effect]);
        }
        markProgress(replyOperationWaitReasons[effect]);
      }
    }
  };
  const setResult = (result: ReplyOperationResult) => {
    backendReady.resolve();
    apply({ type: "result", result });
    toolAuthority.close();
    phaseWait?.close();
    watchdog.beginTerminal();
  };

  const clearState = (
    afterClearBarrier?: PromiseLike<unknown>,
    followupAdmissionBarrierTimeout?: number | ReplyFollowupAdmissionBarrierTimeoutPolicy,
  ) => {
    if (state.cleared) {
      return;
    }
    backendReady.resolve();
    apply({ type: "clear" });
    toolAuthority.close();
    phaseWait?.close();
    evictReplyOperationByOperation.delete(operation);
    detachUpstreamAbort();
    const registeredBarrier = afterClearBarrier
      ? registerFollowupAdmissionBarrier(
          operation,
          afterClearBarrier,
          followupAdmissionBarrierTimeout,
        )
      : undefined;
    updateFollowupAdmissionSessionId(operation);
    startReplyOperationSuccessorBarriers(operation);
    markProgress("reply_operation:ended");
    clearReplyRunState({
      sessionKey: currentSessionKey,
      sessionId: currentSessionId,
      operation,
    });
    if (!registeredBarrier) {
      flushReplyOperationAfterClear(operation, currentSessionId);
      return;
    }
    void registeredBarrier.settled.then(() =>
      flushReplyOperationAfterClear(operation, registeredBarrier.source.sessionId),
    );
  };

  const { retireAdmissionAfterFencing, expireOwner, forceCleanup } = createReplyOperationRecovery({
    readOperation: () => operation,
    readOwner: () => owner,
    hasEnded: ended,
    isOwnerSettled: () => ownerSettled,
    executionCleanups,
    revokeTerminalProducerFences: (isCurrent, options) =>
      terminalProducerFences.revokeAll(isCurrent, options),
    preserveCleanupOutcome: () => {
      cleanupPreservesOutcome ||= state.abortFrozen && !state.result;
    },
    settleResult: () => {
      if (!state.result) {
        setResult(settledResult());
      }
    },
    clearState,
    closeWatchdog: () => watchdog.close(),
    detachUpstreamAbort,
    settleOwner,
  });

  const expireOwnerObserved = async (
    effect: Parameters<typeof expireOwner>[0],
    cleanup: boolean,
  ) => {
    const facts: typeof lastCleanup = { cleanup: "pending", cleanupFailures: 0 };
    lastCleanup = facts;
    try {
      const result = await expireOwner(effect, cleanup);
      facts.cleanup = "returned";
      return result;
    } catch (error) {
      facts.cleanup = "threw";
      facts.cleanupFailures = error instanceof AggregateError ? error.errors.length : 1;
      throw error;
    }
  };

  const complete = (
    barrier?: PromiseLike<unknown>,
    timeoutMs?: number | ReplyFollowupAdmissionBarrierTimeoutPolicy,
  ) => {
    if (barrier) {
      completionTimeout = timeoutMs;
      const completed = Promise.resolve(barrier).then(
        () => {},
        () => {},
      );
      ownerCompletionBarrier = ownerCompletionBarrier
        ? Promise.all([ownerCompletionBarrier, completed]).then(() => {})
        : completed;
    }
    executionCustody.completeWhenReleased(() => {
      producerCompletion.resolve(producerError);
      if (!state.result) {
        setResult(settledResult());
      }
      clearState(ownerCompletionBarrier, completionTimeout);
      settleOwner();
    });
  };

  const abortInternally = (reason?: unknown) => {
    controller.abort(reason);
  };

  const watchdog = createSessionControllerWatchdog({
    startedAtMs,
    isCurrent: () => installed && !ownerSettled,
    readPhase: () =>
      ownerSettled ? "settled" : ended() ? "terminal" : state.abortFrozen ? "finishing" : "active",
    readBackend: () => getAttachedBackend(operation),
    requestStop: (effect) => expireOwnerObserved(effect, false),
    expireCleanup: (effect) => expireOwnerObserved(effect, true),
    onRecovery: (decision) =>
      logReplyWatchdog(operation, decision, {
        operationPhase: state.phase,
        executionStarted: hasReplyOperationExecutionStarted(operation),
        producerFences: terminalProducerFences.size,
        ...lastCleanup,
      }),
  });

  const abortOperation = (
    reason: ReplyBackendCancelReason,
    abortReason: unknown,
    abortedCode: ReplyOperationAbortCode,
  ) => {
    const backend = getAttachedBackend(operation);
    if (!state.result) {
      setResult({ kind: "aborted", code: abortedCode });
      detachUpstreamAbort();
    }
    abortInternally(abortReason);
    try {
      backend?.cancel(reason);
    } finally {
      watchdog.beginTerminal();
    }
  };
  const abortWithReason = (reason: unknown) => {
    const restart = isAgentRunRestartAbortReason(reason);
    const superseded = isAgentRunSupersededAbortReason(reason);
    abortOperation(
      restart ? "restart" : superseded ? "superseded" : "user_abort",
      reason,
      restart ? "aborted_for_restart" : superseded ? "aborted_for_supersession" : "aborted_by_user",
    );
  };
  const abortIfAbortable = (reason: () => unknown) => {
    if (!isReplyOperationAbortable(operation)) {
      return false;
    }
    abortWithReason(reason());
    return true;
  };

  const operation: LiveSessionControllerOperation = {
    [sessionControllerOperationState]: {
      defersImplicitReset(candidateSessionId) {
        return (
          usesSession(candidateSessionId) &&
          ((owner.active === operation && state.phase !== "queued") ||
            (executionCustody.completed && ownerCompletionBarrier !== undefined && !ownerSettled))
        );
      },
      get sourceReplyProgress() {
        return sourceReply.progress;
      },
      get phase() {
        return state.phase;
      },
      turnKind: params.turnKind ?? "visible",
      retireAdmissionAfterFencing,
      forceCleanup,
      registerTerminalProducerFence: (fence) => terminalProducerFences.register(fence),
      bindAttemptToolAuthoritySnapshot: (snapshot) => toolAuthority.bindAttemptSnapshot(snapshot),
    },
    get key() {
      return currentSessionKey;
    },
    get sessionId() {
      return currentSessionId;
    },
    get agentId() {
      return currentAgentId;
    },
    turnKind: params.turnKind === "direct" ? "visible" : (params.turnKind ?? "visible"),
    lifecycleGeneration,
    routeThreadId: params.routeThreadId,
    originatingLeafEntryId: params.originatingLeafEntryId,
    abortSignal: controller.signal,
    watchdog,
    resetTriggered: params.resetTriggered,
    get terminalRecovery() {
      return terminalRecovery;
    },
    get acceptedSteeredInboundAudio() {
      return acceptedSteeredInboundAudio;
    },
    get sourceReplyDelivered() {
      return sourceReply.delivered;
    },
    get toolAuthorityFingerprint() {
      return toolAuthority.toolAuthorityFingerprint;
    },
    get requesterPrincipalKey() {
      return toolAuthority.requesterPrincipalKey;
    },
    get questionAnswerPrincipalKey() {
      return toolAuthority.questionAnswerPrincipalKey;
    },
    get personalToolParticipants() {
      return toolAuthority.personalToolParticipants;
    },
    get toolAuthorityRoute() {
      return toolAuthority.toolAuthorityRoute;
    },
    get requestedToolAuthorityRoute() {
      return toolAuthority.requestedToolAuthorityRoute;
    },
    get automaticFallbackRoute() {
      return toolAuthority.automaticFallbackRoute;
    },
    setAutomaticFallbackRoute: toolAuthority.setAutomaticFallbackRoute,
    get phase() {
      return state.phase === "yielded" ? (state.result ? "completed" : "running") : state.phase;
    },
    get result() {
      return state.result?.kind === "yielded" ? completedResult : state.result;
    },
    get admissionRetired() {
      return state.cleared;
    },
    retireAdmissionAfterFencing,
    get abortFrozen() {
      return state.abortFrozen;
    },
    registerExecutionCleanup(cleanup) {
      if (ownerSettled) {
        throw new Error("Operation already settled");
      }
      executionCleanups.add(cleanup);
      return () => {
        executionCleanups.delete(cleanup);
      };
    },
    registerTerminalProducerFence: (fence) => terminalProducerFences.register(fence),
    get terminalProducerBlocked() {
      return terminalProducerFences.blocked;
    },
    get staleExpiryReason() {
      return staleExpiryReason;
    },
    get startedAtMs() {
      return startedAtMs;
    },
    get lastActivityAtMs() {
      return lastActivityAtMs;
    },
    hasOwnedSessionId(candidateSessionId) {
      const normalizedSessionId = normalizeOptionalString(candidateSessionId);
      return normalizedSessionId ? ownedSessionIds.has(normalizedSessionId) : false;
    },
    captureOwnedSessionIds() {
      return new Set(ownedSessionIds);
    },
    recordActivity,
    setPhase(phase) {
      apply({ type: "phase", phase });
    },
    get backendReadinessHeld() {
      return backendReadinessHeld;
    },
    holdBackendReadiness() {
      backendReadinessHeld = true;
      backendReady = createDeferredCore();
      backendReadyByOperation.set(operation, backendReady);
      return () => {
        backendReadinessHeld = false;
        notifyBackendReady();
      };
    },
    markWaitingForDeferredMaintenance() {
      apply({ type: "maintenance-wait" });
    },
    markDeferredMaintenanceWaitEnded() {
      apply({ type: "maintenance-ready" });
    },
    markWaitingForGlobalLane() {
      apply({ type: "lane-wait" });
    },
    markGlobalLaneWaitEnded() {
      apply({ type: "lane-ready" });
    },
    markTerminalRecovery() {
      terminalRecovery = true;
    },
    markSteeredInputAccepted({ inboundAudio }) {
      noteSteeredReplyInput(operation);
      acceptedSteeredInboundAudio ||= inboundAudio;
      sourceReply = startReplyInput(sourceReply);
    },
    markSourceReplyDelivered() {
      noteReplyOperationSourceReply(operation);
      if (!sourceReply.delivered) {
        sourceReply.delivered = true;
        sourceReplyListeners.forEach((listener) => listener());
      }
    },
    onSourceReplyDelivered(listener) {
      sourceReplyListeners.add(listener);
      return () => sourceReplyListeners.delete(listener);
    },
    bindToolAuthoritySnapshot: toolAuthority.bindToolAuthoritySnapshot,
    bindToolAuthoritySnapshotAsync: toolAuthority.bindToolAuthoritySnapshotAsync,
    projectToolAuthorityFingerprint: toolAuthority.projectToolAuthorityFingerprint,
    projectToolAuthorityFingerprintAsync: toolAuthority.projectToolAuthorityFingerprintAsync,
    projectRequesterToolAuthorityFingerprint:
      toolAuthority.projectRequesterToolAuthorityFingerprint,
    projectRequesterToolAuthorityFingerprintAsync:
      toolAuthority.projectRequesterToolAuthorityFingerprintAsync,
    bindToolAuthorityRoute: toolAuthority.bindToolAuthorityRoute,
    bindToolAuthorityRouteAsync: toolAuthority.bindToolAuthorityRouteAsync,
    updateSessionId(nextSessionId) {
      if (state.result) {
        return;
      }
      const normalizedNextSessionId = normalizeOptionalString(nextSessionId);
      if (!normalizedNextSessionId || usesSession(normalizedNextSessionId)) {
        return;
      }
      recordActivity();
      currentSessionId = normalizedNextSessionId;
      ownedSessionIds.add(currentSessionId);
      addSessionControllerEntryAlias(owner, currentSessionId);
      if (owner.target) {
        bindSessionControllerTarget(
          operation,
          captureSessionTarget({
            ...owner.target,
            aliases: [...owner.logicalAliases],
            incarnation: currentSessionId,
          }),
        );
      }
      updateFollowupAdmissionSessionId(operation);
      updateSuccessorAdmissionSessionId(operation, currentSessionId);
      notifyGatewayWorkMetricsChanged(owner.aliases);
      markProgress("reply_operation:session_updated");
    },
    updateSessionKey(nextSessionKey, agentId, mailboxClaim) {
      const update = prepareReplyRunKeyUpdate(
        operation,
        nextSessionKey,
        agentId,
        state.cleared,
        mailboxClaim,
      );
      if (!update) {
        return;
      }
      recordActivity();
      currentAgentId = update.agentId;
      if (
        update.sessionKey === currentSessionKey &&
        (!mailboxClaim || mailboxClaim.mailbox.owner === owner)
      ) {
        return;
      }
      const previousOwner = { owner, sessionKey: currentSessionKey };
      const capturedTarget = mailboxClaim?.mailbox.owner.target ?? owner.target;
      const target = capturedTarget
        ? captureSessionTarget({
            ...capturedTarget,
            sessionKey: update.sessionKey,
            agentId: update.agentId,
            aliases: mailboxClaim ? capturedTarget.aliases : [update.sessionKey],
            incarnation: mailboxClaim ? capturedTarget.incarnation : undefined,
          })
        : undefined;
      const nextOwner =
        mailboxClaim?.mailbox.owner ?? getSessionControllerEntry(update.sessionKey, target);
      backendReady.resolve();
      backendReady = createDeferredCore();
      backendReadyByOperation.set(operation, backendReady);
      currentSessionKey = update.sessionKey;
      owner = nextOwner;
      adoptReplyOperationController(operation, previousOwner, owner, target, mailboxClaim);
      markProgress("reply_operation:session_key_adopted");
    },
    attachBackend(handle) {
      if (state.result || state.cleared || owner.active !== operation) {
        handle.cancel(
          state.result?.kind === "aborted"
            ? state.result.code === "aborted_for_restart"
              ? "restart"
              : state.result.code === "aborted_for_supersession"
                ? "superseded"
                : "user_abort"
            : "superseded",
        );
        return;
      }
      recordActivity();
      toolAuthority.bindBackendFingerprint(handle.toolAuthorityFingerprint);
      recordOperationBackendRunId(operation, handle.runId);
      const backend = { handle };
      if (owner.attachment?.operation === operation) {
        owner.attachment.backend = backend;
      } else {
        owner.attachment = { operation, backend };
      }
      backendReadinessHeld = false;
      notifyBackendReady();
      if (controller.signal.aborted) {
        handle.cancel("superseded");
      }
    },
    detachBackend(handle) {
      const attachment = owner.attachment;
      if (owner.active === operation && attachment?.backend?.handle === handle) {
        const continuing = !ended() && !state.abortFrozen && !state.cleared;
        if (
          continuing &&
          (backendReadinessHeld ||
            state.phase === "memory_flushing" ||
            state.phase === "preflight_compacting")
        ) {
          if (!backendReadinessHeld) {
            apply({ type: "phase", phase: "queued" });
          }
        } else {
          backendReady.resolve();
          if (continuing) {
            backendReady = createDeferredCore();
            backendReadyByOperation.set(operation, backendReady);
          }
        }
        attachment.backend = undefined;
        if (!("handle" in attachment) && attachment.projectSessionActive === undefined) {
          owner.attachment = undefined;
        }
      }
    },
    freezeAbort() {
      apply({ type: "freeze" });
      backendReady.resolve();
      detachUpstreamAbort();
      watchdog.beginFinalization();
    },
    retainFailureUntilComplete() {},
    yield() {
      const before = state;
      apply({ type: "yield" });
      if (state === before) {
        return false;
      }
      backendReady.resolve();
      toolAuthority.close();
      phaseWait?.close();
      watchdog.beginTerminal();
      return true;
    },
    ownerSettlement: ownerSettlement.promise,
    retainExecution: executionCustody.retain,
    tryRetainExecution: executionCustody.tryRetain,
    complete: () => complete(),
    completeThen(afterClear) {
      runAfterReplyOperationClear(operation, afterClear);
      complete();
    },
    completeWithAfterClearBarrier: complete,
    fail(code, cause) {
      producerError ??= cause;
      if (cleanupPreservesOutcome && !state.result) {
        return;
      }
      apply({ type: "freeze" });
      detachUpstreamAbort();
      if (!state.result) {
        setResult({ kind: "failed", code, cause });
      }
    },
    abort: (reason) => abortIfAbortable(() => reason),
    abortByUser: () => abortIfAbortable(() => createAgentRunDirectAbortError("user-stop")),
    abortForRestart: () => abortIfAbortable(createAgentRunRestartAbortError),
    abortForStall() {
      if (!isReplyOperationAbortable(operation)) {
        return false;
      }
      const backend = getAttachedBackend(operation);
      const stop = watchdog.describeStop();
      staleExpiryReason ??= stop.staleReason;
      apply({ type: "freeze" });
      for (const runId of getOperationBackendRunIds(operation) ?? []) {
        const owned = getAgentRunContext(runId);
        if (owned) {
          owned.watchdogStopped = true;
        }
      }
      setResult({ kind: "failed", code: "run_stalled" });
      detachUpstreamAbort();
      abortInternally(stop.error);
      try {
        backend?.cancel("superseded");
      } finally {
        watchdog.beginTerminal();
      }
      return true;
    },
    supersede(beforeSupersede) {
      const abortFrozen = state.abortFrozen;
      if (
        state.result ||
        cleanupPreservesOutcome ||
        state.cleared ||
        (!abortFrozen && !isReplyOperationAbortable(operation))
      ) {
        return false;
      }
      beforeSupersede?.();
      if (abortFrozen) {
        setResult({ kind: "aborted", code: "aborted_for_supersession" });
        watchdog.beginTerminal();
        return true;
      }
      abortOperation("superseded", createSupersededError(), "aborted_for_supersession");
      return true;
    },
  };

  producerCompletionByOperation.set(operation, producerCompletion.promise);
  operationsByUpstreamAbortSignal.set(operation.abortSignal, operation);
  evictReplyOperationByOperation.set(operation, () => {
    if (state.cleared) {
      return;
    }
    if (!state.result) {
      setResult({ kind: "aborted", code: "aborted_for_restart" });
    }
    abortInternally(createAgentRunRestartAbortError());
    try {
      getAttachedBackend(operation)?.cancel("restart");
    } catch (error) {
      diag.warn(
        `reply run lifecycle eviction cancel failed: sessionKey=${currentSessionKey} error=${String(error)}`,
      );
      throw error;
    } finally {
      watchdog.beginTerminal();
    }
  });

  registerTurnObjectOwner(
    "reply_operation",
    operation,
    undefined,
    operation.turnKind === "visible" ? "chat" : "other",
  );
  backendReadyByOperation.set(operation, backendReady);
  installReplyOperationAdmission(operation, admitted, params.mailboxClaim);
  installed = true;
  watchdog.start();
  markProgress("reply_operation:queued");
  if (upstreamAbortSignal) {
    operationsByUpstreamAbortSignal.set(upstreamAbortSignal, operation);
    const abortFromUpstream = () => {
      if (!state.result) {
        abortWithReason(upstreamAbortSignal.reason);
      }
    };
    if (upstreamAbortSignal.aborted) {
      abortFromUpstream();
    } else {
      upstreamAbortSignal.addEventListener("abort", abortFromUpstream, { once: true });
      upstreamAbortHandler = abortFromUpstream;
    }
  }

  return operation;
}
