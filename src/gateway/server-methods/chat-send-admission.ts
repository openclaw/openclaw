import { randomUUID } from "node:crypto";
import { isFutureDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  isAgentRunDirectAbortReason,
} from "../../agents/run-termination.js";
import { resolveQueueSettings } from "../../auto-reply/reply/queue/settings-runtime.js";
import { resolveSessionWorkStartError } from "../../config/sessions.js";
import {
  applySessionGoalOperation,
  deriveSessionGoalStartId,
} from "../../config/sessions/goals-operation-policy.js";
import { SessionGoalOperationError } from "../../config/sessions/goals-operations.js";
import { isSessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-transcript-projection-error.js";
import { isRebuildingSessionTranscript } from "../../config/sessions/session-transcript-projection-unavailable.js";
import {
  waitForSessionTranscriptProjection,
  isSessionTranscriptIndexReconcileRunning,
} from "../../config/sessions/session-transcript-reconcile.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { formatSessionWorkStartChange } from "../../config/sessions/work-start-error.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  resolveProjectedAgentRunProgressState,
} from "../../infra/agent-run-registry.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import {
  isProgressCardRefreshInputProvenance,
  internalTurnRunProjection,
} from "../../sessions/input-provenance.js";
import {
  beginSessionEffect,
  captureSessionTarget,
  hasSessionControllerQueuedWork,
  readSessionControllerAdmissionError,
} from "../../sessions/session-controller.lifecycle.js";
import { hasEarlierTurnInput } from "../../sessions/session-controller.mailbox-source.js";
import {
  hasRpcSourceForController,
  isRpcSourceRegistered,
} from "../../sessions/session-controller.rpc-sources.js";
import { hasScheduledReplyOwner } from "../../sessions/session-controller.steer.js";
import { captureSessionControllerInterruptBefore } from "../../sessions/session-controller.stop-runtime.js";
import { beginAgentJob } from "../agent-turn/agent-job.js";
import { createChatAbortSignalReason, registerChatAbortController } from "../chat-abort.js";
import type { ClaimedChatImage } from "../chat-image-upload.js";
import { captureIosCompletion } from "../notification-run-facts.js";
import {
  isRestoredInputPaused,
  readQueuedChatInputAdmission,
} from "../queued-chat-input-admission.js";
import type { DedupeEntry } from "../server-shared.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { assertExpectedLeafActive } from "./chat-send-active-leaf.js";
import {
  createAdmittedChatSendCleanup,
  finishAbortedChatSend as publishAbortedChatSend,
  prepareAdmittedChatSendDispatch,
  releaseChatSendCaller,
} from "./chat-send-admission-cleanup.js";
import {
  prepareChatSendAdmissionContext,
  prepareChatSendAcpMetadata,
  prepareChatSendAcpRefresh,
} from "./chat-send-admission-context.js";
import {
  CHAT_SESSION_BUSY,
  createChatSessionRoutingAssertion,
  respondChatSendAdmissionError,
  respondChatSessionRoutingChanged,
  SESSION_INCARNATION_CHANGED,
} from "./chat-send-admission-errors.js";
import { prepareChatSendInterruptAdmission } from "./chat-send-interrupt-admission.js";
import {
  isDirectChatSession,
  isChatSessionResetFresh,
  isLocalChatInputAdmission,
  withChatPlacement,
  type PreparedChatPlacement,
} from "./chat-send-local-input.js";
import {
  consumeChatSendCurrent,
  resolveChatSendRequestConflict,
} from "./chat-send-pre-admission.js";
import type { ChatSendAdmissionParams } from "./chat-send-pre-admission.types.js";
import { prepareChatSendQuestionReplacement } from "./chat-send-question-replacement.js";
import {
  createPendingChatSendReservationAccess,
  readChatSendDedupeResponse,
} from "./chat-send-reservation.js";
import { bindChatSendPreparedSession } from "./chat-send-session-binding.js";
import { captureAdmittedChatSendSessionSettings } from "./chat-send-session-settings.js";
import { prepareChatSendSessionEntry } from "./chat-send-session.js";
import { captureChatSendReplyTargets, prepareActiveSteerInput } from "./chat-send-steer-target.js";
import {
  admitChatSendUploads,
  assertChatSendExclusiveAdmission,
  isChatSendSessionAwaitingResult,
  assertChatSendWorkAdmissionCurrent,
  createChatSendWorkAdmission,
  consumeChatSendAdmissionRetry,
  observeChatSendWork,
  prepareChatSendAdmissionRetry,
  respondChatSendWorkAdmissionFailure,
  withCurrentChatSendRetry,
} from "./chat-send-work-admission.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function admitChatSend(
  params: ChatSendAdmissionParams,
  handler?: GatewayRequestHandlerOptions,
) {
  const { request, session, respond, context, client, diagnostics } = params;
  const { p, turnKind } = request;
  const steer = prepareActiveSteerInput(request, session, respond);
  if (!steer.ok) {
    return steer;
  }
  const requestIdentity = request.requestIdentity;
  const progressRefresh = isProgressCardRefreshInputProvenance(request.systemInputProvenance);
  const {
    rawSessionKey,
    clientRunId,
    cfg,
    storePath,
    entry,
    sessionKey,
    selectedAgent,
    requestedSessionId,
    backingSessionId,
    agentId,
    resolvedSessionModel: sessionModel,
    timeoutMs,
    expectedLeafEntryId,
  } = session;
  const assertSessionTargetCurrent = createChatSessionRoutingAssertion(
    session.sessionRoutingChanged,
    context,
  );
  const cachedMeta = { cached: true, runId: clientRunId };
  const { chatSendTraceAttributes, originatingRoute } = prepareChatSendAdmissionContext(params);
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const pendingAttemptId = randomUUID();
  const reservation = createPendingChatSendReservationAccess({
    context,
    client,
    attemptId: pendingAttemptId,
    requestIdentity,
    request,
    session,
  });
  const pendingRetry = prepareChatSendAdmissionRetry(params);
  const preparedRetry = pendingRetry instanceof Promise ? await pendingRetry : pendingRetry;
  const clearReservationAndThrow = (error: unknown): never => {
    reservation.clear();
    throw error;
  };
  const reserved = await consumeChatSendCurrent(params, () => {
    params.assertCurrent?.();
    const retryComparison = consumeChatSendAdmissionRetry(params, preparedRetry);
    if (retryComparison === false) {
      return undefined;
    }
    const admissionError = readSessionControllerAdmissionError({
      scope: storePath,
      identities: [sessionKey, rawSessionKey, backingSessionId],
      agentId,
    });
    if (admissionError) {
      if (isAgentRunDirectAbortReason(admissionError)) {
        reservation.abort("rpc");
        const aborted = readChatSendDedupeResponse(context.dedupe, clientRunId)!;
        respond(aborted.ok, aborted.payload, aborted.error, cachedMeta);
      } else {
        respondChatSendAdmissionError(admissionError, respond);
      }
      return undefined;
    }
    const uploadAdmission = admitChatSendUploads({ params: p, client, context, respond });
    if (!uploadAdmission.ok) {
      return undefined;
    }
    const retrying = p.retryAbortedAttempt
      ? context.chatRunState.runs.get(clientRunId)?.abortMarker?.unadmitted
      : undefined;
    if (p.retryAbortedAttempt && retrying?.attemptId !== p.retryAbortedAttempt) {
      respondChatSendAdmissionError(new Error(CHAT_SESSION_BUSY), respond);
      return undefined;
    }
    reservation.reserve();
    if (retrying && context.dedupe.get(`chat:${clientRunId}`) === retrying.response) {
      context.dedupe.delete(`chat:${clientRunId}`);
    }
    return { retryComparison, uploadAdmission, retrying };
  }).catch(clearReservationAndThrow);
  if (!reserved) {
    return { ok: false as const };
  }
  if (
    p.requireIdle &&
    hasSessionControllerQueuedWork(storePath, [sessionKey, backingSessionId], agentId)
  ) {
    reservation.clear();
    respondChatSendAdmissionError(new Error(CHAT_SESSION_BUSY), respond);
    return { ok: false as const };
  }
  let retryComparison = reserved.retryComparison;
  const uploadAdmission = reserved.uploadAdmission;
  const reference = request.normalizedAttachments[0];
  let claimedImage: ClaimedChatImage | undefined;
  if (reference?.imageUploadId !== undefined) {
    try {
      const { claimChatImage } = await import("../chat-image-upload.js");
      claimedImage = await claimChatImage(
        client,
        p,
        reference,
        cfg,
        () => {
          params.assertCurrent?.();
          uploadAdmission.assertClientUploadAllowed?.();
        },
        entry?.sessionId,
      );
    } catch (error) {
      reservation.clear();
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return { ok: false as const };
      }
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Check the confirmed photo offset and resume the original upload before sending.",
          { details: { code: "PHOTO_UPLOAD_REQUIRED" } },
        ),
      );
      return { ok: false as const };
    }
  }
  const { retrying } = reserved;
  const preparedGoalEntry =
    request.goalStart && !entry && !requestedSessionId
      ? await prepareChatSendSessionEntry({
          cfg: session.cfg,
          client,
          agentId,
          getRuntimeConfig: context.getRuntimeConfig,
        }).catch(clearReservationAndThrow)
      : undefined;
  let admittedSessionId = preparedGoalEntry?.entry.sessionId ?? backingSessionId ?? clientRunId;
  let replyTargets: ReturnType<typeof captureChatSendReplyTargets> | undefined;
  let gatewayWorkAdmission: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
  let localInputAdmission = false;
  let pendingInputBarrier: Promise<void> | undefined;
  let remotePlacement = false;
  let commitInitialInput = false;
  let initialSessionEntry: InternalSessionEntry | undefined;
  let admittedSessionEntry: InternalSessionEntry | undefined;
  let admittedSessionSettings: ReturnType<typeof captureAdmittedChatSendSessionSettings>;
  let assertInitialSkillSelection: (() => void) | undefined;
  let replaceQuestion: (() => void) | undefined;
  let reservationSuperseded = false;
  let supersedingResult: DedupeEntry | undefined;
  let assertSourceAuthority: (() => void) | undefined = params.assertCurrent;
  let assertAcceptedInputAuthority: (() => void) | undefined;
  const sessionTarget = captureSessionTarget({
    storeScope: storePath,
    physicalStorePath: session.physicalStorePath,
    sessionKey,
    aliases: [rawSessionKey, session.sessionTarget.storeKey],
    agentId,
    incarnation: admittedSessionId,
  });
  const admittedRunAbort = registerChatAbortController({
    target: sessionTarget,
    policy: resolveQueueSettings({
      cfg,
      channel: originatingRoute.originatingChannel,
      sessionEntry: entry,
      inlineMode: request.participating ? "followup" : p.queueMode,
    }),
    authority: { assertCurrent: () => assertSourceAuthority?.() },
    runId: clientRunId,
    sessionId: admittedSessionId,
    sessionKey,
    agentId: selectedAgent.agentId,
    timeoutMs,
    ownerConnId: normalizeOptionalString(client?.connId),
    ownerDeviceId: normalizeOptionalString(client?.connect?.device?.id),
    providerId: sessionModel?.provider,
    authProviderId:
      sessionModel && resolveProviderIdForAuth(sessionModel.provider, { config: cfg }),
    kind: "chat-send",
    turnKind,
    ...(progressRefresh ? { controlUiVisible: false, projectSessionActive: false } : {}),
    lifecycleGeneration,
  });
  if (admittedRunAbort.registered) {
    admittedRunAbort.entry.adapter.stopQueuedInput =
      readQueuedChatInputAdmission(clientRunId)?.stopQueuedInput;
  }
  const reservedInput = admittedRunAbort.entry?.input;
  if (reservedInput && progressRefresh) {
    reservedInput.progressCardRefresh = true;
  }
  if (
    reservedInput &&
    p.queueMode === "steer" &&
    hasScheduledReplyOwner(reservedInput.mailbox.owner.active)
  ) {
    reservedInput.scheduledAtAdmission = true;
  }
  const interruptInput =
    admittedRunAbort.entry?.input.policy.mode === "interrupt"
      ? admittedRunAbort.entry.input
      : undefined;
  const interruptRecording =
    interruptInput &&
    request.targetPrecondition &&
    request.normalizedAttachments.some((attachment) => attachment.type === "native-audio");
  const runInterruptCapture =
    interruptInput && !request.humanAddressed
      ? captureSessionControllerInterruptBefore(interruptInput)
      : undefined;
  const placementService = context.workerSessionPlacementService;
  const isPendingReservationCurrent = () => {
    const marker = context.chatRunState.runs.get(clientRunId)?.abortMarker;
    if (marker && (!retrying || marker.unadmitted !== retrying)) {
      return false;
    }
    const currentReservation = reservation.read();
    if (
      currentReservation &&
      normalizeOptionalString(currentReservation.payload.attemptId) !== pendingAttemptId
    ) {
      reservationSuperseded = true;
      return false;
    }
    if (!currentReservation) {
      const terminalResult = readChatSendDedupeResponse(context.dedupe, clientRunId);
      if (
        terminalResult ||
        (admittedRunAbort.entry &&
          !isRpcSourceRegistered(admittedRunAbort.entry) &&
          hasRpcSourceForController(clientRunId, admittedRunAbort.entry))
      ) {
        reservationSuperseded = true;
        supersedingResult = terminalResult;
        return false;
      }
    }
    if (lifecycleGeneration !== getAgentEventLifecycleGeneration()) {
      admittedRunAbort.controller.abort(createAgentRunRestartAbortError());
      reservation.abort("restart");
      return false;
    }
    if (!isFutureDateTimestampMs(currentReservation?.payload.expiresAtMs, { nowMs: Date.now() })) {
      admittedRunAbort.controller.abort(createChatAbortSignalReason("timeout", "timeout"));
      reservation.abort("timeout");
      return false;
    }
    return true;
  };
  let projectionFailure: unknown;
  let assertRetryCurrent: (() => void) | undefined;
  const commitChatWorkAdmission = async (
    initialAcp: Awaited<ReturnType<typeof prepareChatSendAcpMetadata>> | null,
    preparedPlacement?: PreparedChatPlacement,
  ): Promise<void> => {
    let acp = initialAcp;
    if (context.workerSessionPlacementService !== placementService) {
      throw new Error("Worker placement owner changed during chat admission; retry.");
    }
    if (placementService && preparedPlacement?.sessionId !== admittedSessionId) {
      using placementPhase = diagnostics?.scope("detail.admission.placement_prepare");
      return await withChatPlacement(placementService, admittedSessionId, (prepared) => {
        placementPhase?.finish();
        return commitChatWorkAdmission(acp, prepared);
      });
    }
    let refreshPlacement = false;
    for (;;) {
      let pendingPlacementRead: (() => Promise<void>) | undefined;
      let pendingAcpRead: (() => ReturnType<typeof prepareChatSendAcpMetadata>) | undefined;
      using currentPhase = diagnostics?.scope("detail.admission.current_session");
      await withCurrentChatSendRetry(params, pendingAttemptId, (latestSession, comparison) => {
        assertRetryCurrent?.();
        retryComparison = comparison;
        params.assertCurrent?.();
        const retainedRequestConflict = resolveChatSendRequestConflict(
          params,
          retryComparison,
          pendingAttemptId,
        );
        if (retainedRequestConflict) {
          throw new Error(retainedRequestConflict.message);
        }
        if (!isPendingReservationCurrent()) {
          return;
        }
        const latestEntry = latestSession.entry;
        const latestSessionId = latestEntry?.sessionId;
        if (request.targetPrecondition?.matches(latestEntry) === false) {
          throw new Error(SESSION_INCARNATION_CHANGED);
        }
        admittedSessionEntry = latestEntry;
        const requestConflict = resolveChatSendRequestConflict(
          { ...params, session: { ...session, entry: latestEntry } },
          retryComparison,
          pendingAttemptId,
        );
        if (requestConflict) {
          throw new Error(requestConflict.message);
        }
        admittedSessionSettings = captureAdmittedChatSendSessionSettings({
          commit: true,
          entry: latestEntry,
          expectedPermissionMode: p.expectedPermissionMode,
          expectedToolOverrides: p.expectedToolOverrides,
        });
        assertChatSendExclusiveAdmission(request, session);
        if (entry && !latestEntry) {
          throw new Error(`Session "${sessionKey}" was deleted while starting work. Retry.`);
        }
        if ((request.goalStart || p.queueMode !== "steer") && expectedLeafEntryId !== undefined) {
          assertExpectedLeafActive(
            latestSession,
            expectedLeafEntryId,
            request.targetPrecondition !== undefined,
          );
        }
        if (backingSessionId && latestSessionId !== backingSessionId) {
          throw new Error(
            formatSessionWorkStartChange(
              sessionKey,
              latestSessionId ? "session replaced" : "session removed",
            ),
          );
        }
        pendingAcpRead = prepareChatSendAcpRefresh(params, acp, latestSession);
        if (pendingAcpRead) {
          return;
        }
        const archivedError = resolveSessionWorkStartError(sessionKey, latestEntry, {
          allowPendingWorkspace: true,
          providerReviewAcknowledgment: request.providerReviewAcknowledgment,
          runId: clientRunId,
        });
        if (archivedError) {
          throw new Error(archivedError);
        }
        admittedSessionId = latestSessionId ?? backingSessionId ?? clientRunId;
        replyTargets ??= captureChatSendReplyTargets(request, steer.target, admittedRunAbort.entry);
        if (request.goalStart && !latestEntry && !requestedSessionId) {
          const prepared = preparedGoalEntry!;
          const sessionId = prepared.entry.sessionId;
          const { goal } = applySessionGoalOperation(
            prepared.entry,
            {
              action: "start",
              operationId: clientRunId,
              goalId: deriveSessionGoalStartId(sessionId, clientRunId),
              objective: request.goalStart.objective,
            },
            Date.now(),
          );
          initialSessionEntry = { ...prepared.entry, goal };
          assertInitialSkillSelection = prepared.assertSkillSelection;
          admittedSessionId = sessionId;
        }
        if (context.workerSessionPlacementService !== placementService) {
          throw new Error("Worker placement owner changed during chat admission; retry.");
        }
        const placementChanged = preparedPlacement?.sessionId !== admittedSessionId;
        if (placementService && placementChanged) {
          refreshPlacement = true;
          return;
        }
        const preparedRead = preparedPlacement?.facts.prepareRead();
        if (preparedRead) {
          pendingPlacementRead = observeChatSendWork(preparedRead);
          return;
        }
        const placement = preparedPlacement?.facts.current();
        remotePlacement = Boolean(placement && placement.state !== "local");
        const acpMeta = acp?.meta ?? null;
        if (
          request.goalStart &&
          latestEntry &&
          !isDirectChatSession({
            goal: true,
            entry: latestEntry,
            acpMeta,
            sessionKey: latestSession.canonicalKey,
            requestedSessionId,
          })
        ) {
          throw new SessionGoalOperationError(
            "invalid",
            "Goals start only in a direct chat session. Send this as a normal message instead.",
          );
        }
        if (
          request.goalStart &&
          latestEntry &&
          !isChatSessionResetFresh(params, latestSession, latestEntry)
        ) {
          throw new SessionGoalOperationError(
            "invalid",
            "This session has reset. Send a message to start the new session, then start the goal.",
          );
        }
        const localInput = isLocalChatInputAdmission(
          params,
          latestSession,
          initialSessionEntry,
          placement,
          acpMeta,
        );
        const idleForInput =
          !pendingInputBarrier &&
          !p.replacesQueued &&
          (localInput || params.sessionCreate === true || p.requireIdle === true) &&
          replyTargets.expectedActiveReplyOperation === undefined &&
          !(admittedRunAbort.entry && hasEarlierTurnInput(admittedRunAbort.entry.input)) &&
          resolveProjectedAgentRunProgressState({
            agentId,
            sessionId: admittedSessionId,
            sessionKeys: [sessionKey],
          }) === undefined &&
          !isRestoredInputPaused(clientRunId, latestEntry) &&
          !isChatSendSessionAwaitingResult(session, latestEntry);
        if (p.requireIdle && !idleForInput) {
          throw new Error(CHAT_SESSION_BUSY);
        }
        if (
          retrying &&
          (!retrying.view.matches(latestEntry) || !comparison || comparison.submitted)
        ) {
          throw new Error(CHAT_SESSION_BUSY);
        }
        localInputAdmission = localInput && idleForInput;
        commitInitialInput = params.sessionCreate === true && idleForInput;
        if (initialSessionEntry && !localInputAdmission) {
          throw new SessionGoalOperationError(
            "invalid",
            "This session cannot start with a goal. Send a first message, then start the goal.",
          );
        }
      }).catch((error: unknown) => {
        if (isSessionTranscriptProjectionUnavailableError(error)) {
          projectionFailure = error;
          isPendingReservationCurrent();
        }
        throw error;
      });
      if (pendingAcpRead) {
        currentPhase?.finish();
        acp = await pendingAcpRead();
        continue;
      }
      if (!pendingPlacementRead) {
        break;
      }
      currentPhase?.mark("detail.admission.placement_refresh");
      await pendingPlacementRead();
    }
    return refreshPlacement ? commitChatWorkAdmission(acp) : undefined;
  };

  let capturedOperator: Awaited<ReturnType<typeof prepareChatSendInterruptAdmission>>["operator"];
  let releaseCapturedOperator = () => {};
  let interruptedActiveRun = false;
  let interruptAfterRecording: (() => boolean) | undefined;
  let retainedRequestConflict: ReturnType<typeof resolveChatSendRequestConflict>;
  try {
    using workPhase = diagnostics?.scope("detail.admission.work");
    using admissionPhase = diagnostics?.scope("detail.admission.operator");
    const preparedInterrupt = await prepareChatSendInterruptAdmission({
      operator: { ...params, runId: clientRunId },
      interruptCapture: runInterruptCapture,
      entry: admittedRunAbort.entry,
      assertCurrent: params.assertCurrent,
      assertSessionTargetCurrent,
      abortSignal: admittedRunAbort.controller.signal,
    });
    capturedOperator = preparedInterrupt.operator;
    releaseCapturedOperator = capturedOperator.release;
    const acp = await prepareChatSendAcpMetadata(params);
    admissionPhase?.mark("detail.admission.lifecycle_prepare");
    const acquire = (signal?: AbortSignal) =>
      beginSessionEffect({
        signal,
        producer: "chat-send",
        deferInputUntil:
          backingSessionId &&
          request.ordinaryChat &&
          !p.requireIdle &&
          !request.activeSteer &&
          !request.systemInputProvenance &&
          (!p.queueMode || p.queueMode === "followup")
            ? (ready) => {
                pendingInputBarrier = ready;
              }
            : undefined,
        agentId,
        sourceInput: admittedRunAbort.entry?.input,
        inspectAwaitedOperation: () => {
          const adapter = admittedRunAbort.entry?.adapter;
          return adapter?.projectSessionTerminalPending ||
            adapter?.projectSessionTerminalPersistence
            ? "chat-terminal-persistence"
            : undefined;
        },
        isSettling: () => admittedRunAbort.entry?.adapter.terminalOutcomeObserved === true,
        target: sessionTarget,
        storeWriterIdentities: [sessionKey, session.sessionTarget.storeKey],
        assertAllowed: () => {
          params.assertCurrent?.();
          assertSessionTargetCurrent();
          assertChatSendExclusiveAdmission(request, session);
        },
        revalidateAllowed: async () => {
          assertRetryCurrent?.();
          admissionPhase?.finish();
          using _ = diagnostics?.scope("detail.admission.revalidate");
          return await commitChatWorkAdmission(acp);
        },
        onInterrupt: (reason) => {
          admittedRunAbort.controller.abort(reason);
        },
      });
    try {
      gatewayWorkAdmission = await acquire();
    } catch (error) {
      const path = session.sessionTarget.storePath;
      if (
        error !== projectionFailure ||
        !backingSessionId ||
        p.queueMode === "steer" ||
        !expectedLeafEntryId ||
        retrying ||
        !isRebuildingSessionTranscript(error, { sessionId: backingSessionId }) ||
        !isPendingReservationCurrent() ||
        !isSessionTranscriptIndexReconcileRunning({ agentId, path })
      ) {
        throw error;
      }
      const remaining = session.now + timeoutMs - Date.now();
      if (remaining <= 0) {
        throw error;
      }
      const signal = handler?.signal
        ? AbortSignal.any([handler.signal, admittedRunAbort.controller.signal])
        : admittedRunAbort.controller.signal;
      const deadline = AbortSignal.timeout(
        Math.min(remaining, resolveTimeoutMs("gateway.chat-history-wait", 3000, cfg)),
      );
      const recovery = AbortSignal.any([signal, deadline]);
      try {
        await waitForSessionTranscriptProjection(
          { agentId, sessionKey, sessionId: backingSessionId, storePath: path },
          recovery,
        );
      } catch {
        throw error;
      }
      assertRetryCurrent = () => {
        if (
          recovery.aborted ||
          Date.now() >= session.now + timeoutMs ||
          !isPendingReservationCurrent()
        ) {
          throw error;
        }
        params.assertCurrent?.();
      };
      assertRetryCurrent();
      const acquisition = new AbortController();
      const cancel = () => acquisition.abort(error);
      recovery.addEventListener("abort", cancel, { once: true });
      try {
        gatewayWorkAdmission = await acquire(acquisition.signal);
      } finally {
        recovery.removeEventListener("abort", cancel);
        assertRetryCurrent = undefined;
      }
    }
    if (request.activeSteer && !capturedOperator.authority) {
      throw new Error("This input requires a current authenticated operator request.");
    }
    if (handler && replyTargets?.target) {
      replaceQuestion = await prepareChatSendQuestionReplacement(
        handler,
        request,
        sessionKey,
        replyTargets.target.runId,
        capturedOperator.authority?.grant,
      );
    }
    admittedRunAbort.initializeTiming({ now: Date.now(), timeoutMs });
    workPhase?.finish();
    if (
      admittedRunAbort.controller.signal.aborted &&
      !readChatSendDedupeResponse(context.dedupe, clientRunId)
    ) {
      reservation.abort(admittedRunAbort.entry?.adapter.abortStopReason ?? "rpc");
    }
    admittedRunAbort.controller.signal.throwIfAborted();
    params.assertCurrent?.();
    retainedRequestConflict = await consumeChatSendCurrent(params, () =>
      resolveChatSendRequestConflict(params, retryComparison, pendingAttemptId),
    );
    if (retrying && !retainedRequestConflict) {
      if (
        !admittedRunAbort.registered ||
        context.chatRunState.runs.get(clientRunId)?.abortMarker?.unadmitted !== retrying ||
        context.dedupe.has(`chat:${clientRunId}`) ||
        !isPendingReservationCurrent()
      ) {
        throw new Error(CHAT_SESSION_BUSY);
      }
      admittedRunAbort.controller.signal.throwIfAborted();
      context.chatRunState.deleteAbortMarker(clientRunId);
      beginAgentJob(clientRunId);
    }
    if (
      runInterruptCapture &&
      !retainedRequestConflict &&
      !reservationSuperseded &&
      isPendingReservationCurrent() &&
      admittedRunAbort.registered
    ) {
      if (interruptRecording) {
        interruptAfterRecording = preparedInterrupt.interrupt;
      } else {
        interruptedActiveRun = preparedInterrupt.interrupt();
      }
    }
    if (p.queueMode === "interrupt" || !replyTargets?.target) {
      handler?.takeSessionInterventionDecision?.()?.();
    }
  } catch (err) {
    const retryAdopted =
      (await params.adoptConcurrentSession?.(err)) === true &&
      !admittedRunAbort.controller.signal.aborted &&
      isPendingReservationCurrent();
    const pendingReservationAtFailure = reservation.clear();
    admittedRunAbort.cleanup();
    gatewayWorkAdmission?.release();
    releaseCapturedOperator();
    if (retryAdopted) {
      throw err;
    }
    respondChatSendWorkAdmissionFailure(
      params,
      err,
      {
        attemptId: pendingAttemptId,
        lifecycleGeneration,
        pendingReservation: pendingReservationAtFailure,
        requestIdentity,
        runAbort: admittedRunAbort,
      },
      retryComparison,
    );
    return { ok: false as const };
  }
  if (retainedRequestConflict) {
    reservation.clear();
    admittedRunAbort.cleanup();
    gatewayWorkAdmission.release();
    capturedOperator.release();
    respond(false, undefined, retainedRequestConflict);
    return { ok: false as const };
  }
  if (
    admittedRunAbort?.registered &&
    !reservationSuperseded &&
    !readChatSendDedupeResponse(context.dedupe, clientRunId)
  ) {
    context.dedupe.set(`chat:${clientRunId}`, {
      ts: Date.now(),
      ok: true,
      requestIdentity,
    });
  }
  reservation.clear();
  const releaseAdmissionOwners = () => {
    gatewayWorkAdmission.release();
    capturedOperator.release();
  };
  if (reservationSuperseded) {
    admittedRunAbort.cleanup();
    releaseAdmissionOwners();
    const supersedingCached =
      supersedingResult ?? readChatSendDedupeResponse(context.dedupe, clientRunId);
    if (supersedingCached) {
      respond(supersedingCached.ok, supersedingCached.payload, supersedingCached.error, cachedMeta);
      return { ok: false as const };
    }
    respond(true, { runId: clientRunId, status: "in_flight" as const }, undefined, cachedMeta);
    return { ok: false as const };
  }
  if (lifecycleGeneration !== getAgentEventLifecycleGeneration()) {
    if (admittedRunAbort.entry) {
      admittedRunAbort.entry.adapter.abortStopReason = "restart";
    }
    admittedRunAbort.controller.abort(createAgentRunDirectAbortError("restart"));
    admittedRunAbort.cleanup();
    releaseAdmissionOwners();
    if (!readChatSendDedupeResponse(context.dedupe, clientRunId)) {
      reservation.abort(admittedRunAbort.entry?.adapter.abortStopReason ?? "restart");
    }
    const aborted = readChatSendDedupeResponse(context.dedupe, clientRunId);
    respond(aborted?.ok ?? true, aborted?.payload, aborted?.error, cachedMeta);
    return { ok: false as const };
  }
  if (!admittedRunAbort.registered) {
    releaseAdmissionOwners();
    respond(true, { runId: clientRunId, status: "in_flight" as const }, undefined, cachedMeta);
    return { ok: false as const };
  }
  assertSourceAuthority = () => {
    assertAcceptedInputAuthority?.();
    assertSessionTargetCurrent();
    if (!gatewayWorkAdmission?.isActive()) {
      throw new Error("Chat source preparation custody ended");
    }
  };
  const dispatchCustody = await prepareAdmittedChatSendDispatch({
    params,
    assertSessionTargetCurrent,
    runAbort: admittedRunAbort,
    admission: gatewayWorkAdmission,
    releaseCaller: () => releaseChatSendCaller({ operator: capturedOperator, request, session }),
  });
  if (!dispatchCustody) {
    return { ok: false as const };
  }
  const { releaseCallerAuthority, releaseGatewayRootContinuation } = dispatchCustody;

  const acquiredGatewayWorkAdmission = gatewayWorkAdmission;
  const sourceRef = admittedRunAbort.entry;
  let sessionPreparationActive = true;
  const onSessionPrepared = bindChatSendPreparedSession({
    runId: clientRunId,
    sessionKey,
    sourceRef,
    lifecycleGeneration,
    admission: {
      isActive: () => sessionPreparationActive && acquiredGatewayWorkAdmission.isActive(),
    },
  });
  const retainedWork = createChatSendWorkAdmission({
    admission: acquiredGatewayWorkAdmission,
    followRegistration: params.followRegistration,
    releaseCallerAuthority,
    releaseGatewayRootContinuation,
    logGateway: context.logGateway,
    terminal: {
      target: session.sessionTarget,
      storePath,
      sourceRef,
      lifecycleRevision:
        admittedSessionEntry?.lifecycleRevision ?? initialSessionEntry?.lifecycleRevision,
      isActive: () => acquiredGatewayWorkAdmission.isActive(),
    },
  });
  const { cleanup: cleanupAdmittedRun, setDiscardPreparedMedia } = createAdmittedChatSendCleanup({
    cleanupAbort: () => {
      sessionPreparationActive = false;
      admittedRunAbort.cleanup();
    },
    releaseRetainedWork: retainedWork.release,
  });
  const rejectSessionRoutingChanged = () => {
    cleanupAdmittedRun();
    clearAgentRunContext(clientRunId, lifecycleGeneration);
    respondChatSessionRoutingChanged(respond);
  };
  const iosCompletion =
    !progressRefresh && turnKind === "main"
      ? captureIosCompletion(client, context.nodeRegistry?.agentFinishedPushVersions)
      : undefined;
  claimAgentRunContext(clientRunId, {
    ...(iosCompletion ? { iosCompletion } : {}),
    agentId: selectedAgent.agentId ?? agentId,
    sessionKey,
    sessionId: admittedSessionId,
    lifecycleGeneration,
    ...internalTurnRunProjection(request.systemInputProvenance),
  });

  return {
    ok: true as const,
    value: {
      activeRunAbort: admittedRunAbort,
      ...(!interruptInput && request.recordingRunId
        ? { recordingRunId: request.recordingRunId }
        : {}),
      claimedImage,
      remotePlacement,
      operatorAuthority: capturedOperator.authority,
      armOperatorRunCancellation: capturedOperator.armCancellation,
      retireOperatorRunCancellation: capturedOperator.retireCancellation,
      admittedSessionSettings,
      senderTimeZone: params.sessionMutationAuthorization?.hasInvitedSessionWriter
        ? (resolveReportedTimeZone(request.clientInfo?.timeZone) ?? null)
        : undefined,
      admittedSessionId,
      expectedActiveReplyOperation: replyTargets?.expectedActiveReplyOperation,
      sourceRef,
      bindAcceptedInputAuthority: (assertCurrent: () => void) => {
        assertAcceptedInputAuthority = () => {
          retainedWork.assertCommittedDestinationCurrent();
          assertCurrent();
        };
      },
      onSessionPrepared,
      initialSessionEntry,
      admittedSessionEntry,
      chatSendTraceAttributes,
      assertInitialSkillSelection,
      cleanupAdmittedRun,
      finishAbortedChatSend: (phase?: "preparing") =>
        publishAbortedChatSend({
          unsubmittedRecording:
            phase === "preparing" &&
            !request.p.requireIdle &&
            !readQueuedChatInputAdmission(clientRunId) &&
            request.normalizedAttachments.some((attachment) => attachment.type === "native-audio"),
          context,
          respond,
          runId: clientRunId,
          lifecycleGeneration,
          stopReason: admittedRunAbort.entry?.adapter.abortStopReason,
          sourceRef,
          cleanup: cleanupAdmittedRun,
        }),
      gatewayWorkAdmission,
      lifecycleGeneration,
      markInputAccepted: reservation.markInputAccepted,
      interruptedActiveRun,
      ...(interruptAfterRecording ? { interruptAfterRecording } : {}),
      messageInjectionTarget:
        request.activeSteer || p.queueMode === "steer" || replaceQuestion
          ? replyTargets?.target
          : undefined,
      replaceQuestion,
      originatingRoute,
      rejectSessionRoutingChanged,
      releaseSourceWorkAdmission: retainedWork.release,
      retainGatewayWorkAdmission: retainedWork.retain,
      recordFailureNotice: retainedWork.recordFailureNotice,
      withInputCommitPublication: retainedWork.withInputCommitPublication,
      acquireInputActor: () => retainedWork.acquireInputActor(),
      setPendingInputCleanup: retainedWork.setPendingInputCleanup,
      assertClientUploadAllowed: uploadAdmission.assertClientUploadAllowed,
      assertWorkAdmissionCurrent: () =>
        assertChatSendWorkAdmissionCurrent({
          retainedWork,
          admission: acquiredGatewayWorkAdmission,
          lifecycleGeneration,
          controller: admittedRunAbort.controller,
          sourceRef,
        }),
      localInputAdmission,
      pendingInputBarrier,
      commitInitialInput,
      ...(handler?.resolvedWorktreeBase
        ? { resolvedWorktreeBase: handler.resolvedWorktreeBase }
        : {}),
      setDiscardAbandonedPreparedMedia: setDiscardPreparedMedia,
    },
  };
}

type ChatSendAdmissionResult = Awaited<ReturnType<typeof admitChatSend>>;
export type AdmittedChatSend = Extract<ChatSendAdmissionResult, { ok: true }>["value"];
