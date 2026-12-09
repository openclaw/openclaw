import { randomUUID } from "node:crypto";
import { isFutureDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  isAgentRunDirectAbortReason,
} from "../../agents/run-termination.js";
import { resolveQueueSettings } from "../../auto-reply/reply/queue/settings-runtime.js";
import { resolveSessionWorkStartError } from "../../config/sessions.js";
import { SessionGoalOperationError } from "../../config/sessions/goals-operations.js";
import { readSessionQueuedInputPage } from "../../config/sessions/session-pending-input-history.js";
import { isSessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-transcript-projection-error.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  resolveProjectedAgentRunProgressState,
} from "../../infra/agent-run-registry.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import {
  isProgressCardRefreshInputProvenance,
  progressCardRefreshRunProjection,
} from "../../sessions/input-provenance.js";
import {
  beginSessionEffect,
  captureSessionTarget,
  readSessionControllerAdmissionError,
} from "../../sessions/session-controller.lifecycle.js";
import { captureReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import {
  hasRpcSourceForController,
  isRpcSourceRegistered,
} from "../../sessions/session-controller.rpc-sources.js";
import { captureSessionControllerInterruptBefore } from "../../sessions/session-controller.stop-runtime.js";
import { captureSessionControllerStop } from "../../sessions/session-controller.stop.js";
import { createChatAbortSignalReason, registerChatAbortController } from "../chat-abort.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import type { DedupeEntry } from "../server-shared.js";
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
  ChatEarlyAdmissionRefusal,
  createChatSessionRoutingAssertion,
  respondChatSendAdmissionError,
  respondChatSessionRoutingChanged,
  SESSION_INCARNATION_CHANGED,
} from "./chat-send-admission-errors.js";
import {
  isLocalChatInputAdmission,
  resolveRuntimeGoalAdmission,
  withGoalChatPlacement,
  type PreparedGoalChatPlacement,
} from "./chat-send-goal-admission.js";
import { prepareGoalChatSendRetry } from "./chat-send-goal-retry.js";
import { prepareChatSendInterruptAdmission } from "./chat-send-interrupt-admission.js";
import {
  consumeChatSendCurrent,
  resolveChatSendRequestConflict,
} from "./chat-send-pre-admission.js";
import type { ChatSendAdmissionParams } from "./chat-send-pre-admission.types.js";
import { prepareChatSendQuestionReplacement } from "./chat-send-question-replacement.js";
import {
  createPendingChatSendReservationAccess,
  inspectGoalChatSendRetry,
  readChatSendDedupeResponse,
} from "./chat-send-reservation.js";
import { bindChatSendPreparedSession } from "./chat-send-session-binding.js";
import { captureAdmittedChatSendSessionSettings } from "./chat-send-session-settings.js";
import { prepareChatSendSessionEntry } from "./chat-send-session.js";
import { captureChatSendReplyTargets, prepareActiveSteerInput } from "./chat-send-steer-target.js";
import {
  admitChatSendUploads,
  assertChatSendExclusiveAdmission,
  assertChatSendWorkAdmissionCurrent,
  createChatSendWorkAdmission,
  consumeChatSendAdmissionRetry,
  observeChatSendWork,
  prepareChatSendAdmissionRetry,
  respondChatSendWorkAdmissionFailure,
  withCurrentChatSendRetry,
} from "./chat-send-work-admission.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/** Reserve the session lifecycle and register the abortable run before attachment work. */
export async function admitChatSend(
  params: ChatSendAdmissionParams,
  handler?: GatewayRequestHandlerOptions,
) {
  const { request, session, respond, context, client, diagnostics } = params;
  const { p, turnKind } = request;
  const { earlyAdmission } = p;
  const steer = prepareActiveSteerInput(request, session, respond);
  if (!steer.ok) {
    return steer;
  }
  const requestIdentity = request.goalOperation?.requestFingerprint ?? request.requestIdentity;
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
  const preparedGoalRetry = request.goalOperation
    ? await prepareGoalChatSendRetry(params)
    : undefined;
  const pendingRetry = prepareChatSendAdmissionRetry(params);
  const preparedRetry = pendingRetry instanceof Promise ? await pendingRetry : pendingRetry;
  const clearReservationAndThrow = (error: unknown): never => {
    reservation.clear();
    throw error;
  };
  const reserved = await consumeChatSendCurrent(params, () => {
    params.assertCurrent?.();
    const goalRetry = inspectGoalChatSendRetry({ ...params, prepared: preparedGoalRetry });
    if (goalRetry.kind !== "new") {
      if (goalRetry.kind === "replay") {
        respond(true, { ...goalRetry.receipt, replayed: true }, undefined, cachedMeta);
      }
      return undefined;
    }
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
    // Keeps the run abortable; admission rejects it once expired or missing, never revives it.
    const knownPriorAttempt =
      retryComparison?.submitted !== undefined ||
      context.dedupe.has(`chat:${clientRunId}`) ||
      readQueuedChatInputAdmission(clientRunId) !== undefined;
    reservation.reserve();
    return { retryComparison, uploadAdmission, knownPriorAttempt };
  }).catch(clearReservationAndThrow);
  if (!reserved) {
    return { ok: false as const };
  }
  let retryComparison = reserved.retryComparison;
  const uploadAdmission = reserved.uploadAdmission;
  const preparedGoalEntry =
    request.goalOperation?.action === "start" && !entry && !requestedSessionId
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
  let localGoalAdmission = false;
  let localInputAdmission = false;
  let commitInitialInput = false;
  let runtimeGoal: "local" | "worker" | undefined;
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
    physicalStorePath: session.sessionTarget.readSource?.path,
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
      inlineMode: request.participating || earlyAdmission ? "followup" : p.queueMode,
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
  // A message to people never interrupts or steers the active run.
  let earlyInterruptCapture: ReturnType<typeof captureSessionControllerStop> | undefined;
  const runInterruptCapture =
    admittedRunAbort.entry?.input.policy.mode === "interrupt" && !request.humanAddressed
      ? captureSessionControllerInterruptBefore(admittedRunAbort.entry.input)
      : undefined;
  const placementService = context.workerSessionPlacementService;
  const isPendingReservationCurrent = () => {
    if (context.chatRunState.hasAbortMarker(clientRunId)) {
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
  const commitChatWorkAdmission = async (
    initialAcp: Awaited<ReturnType<typeof prepareChatSendAcpMetadata>> | null,
    preparedPlacement?: PreparedGoalChatPlacement,
  ): Promise<void> => {
    let acp = initialAcp;
    if (context.workerSessionPlacementService !== placementService) {
      throw new Error("Worker placement owner changed during chat admission; retry.");
    }
    if (placementService && preparedPlacement?.sessionId !== admittedSessionId) {
      using placementPhase = diagnostics?.scope("detail.admission.placement_prepare");
      return await withGoalChatPlacement(placementService, admittedSessionId, (prepared) => {
        placementPhase?.finish();
        return commitChatWorkAdmission(acp, prepared);
      });
    }
    // Unclaimed durable work may not have a process-local mailbox entry yet.
    const retainedQueue =
      earlyAdmission && !reserved.knownPriorAttempt && entry && backingSessionId
        ? await readSessionQueuedInputPage({
            agentId,
            sessionKey: session.sessionTarget.storeKey,
            sessionId: backingSessionId,
            storePath: session.sessionTarget.readSource?.path ?? storePath,
          })
        : undefined;
    let refreshPlacement = false;
    for (;;) {
      let pendingPlacementRead: (() => Promise<void>) | undefined;
      let pendingAcpRead: (() => ReturnType<typeof prepareChatSendAcpMetadata>) | undefined;
      using currentPhase = diagnostics?.scope("detail.admission.current_session");
      await withCurrentChatSendRetry(params, pendingAttemptId, (latestSession, comparison) => {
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
        // A reset between preparation and write admission must leave the replacement untouched.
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
        const decideEarly = earlyAdmission && !reserved.knownPriorAttempt && !comparison?.submitted;
        const refuseEarly = (reason: string): never => {
          if (!decideEarly || !admittedRunAbort.registered) {
            throw new Error("Chat input ownership is indeterminate; retry the same request.");
          }
          throw new ChatEarlyAdmissionRefusal(reason);
        };
        if (earlyAdmission && latestSessionId !== requestedSessionId) {
          refuseEarly(SESSION_INCARNATION_CHANGED);
        }
        if (earlyAdmission && !readQueuedChatInputAdmission(clientRunId)) {
          const transcript = latestSession.transcript;
          if (transcript?.activeLeafEntryId === undefined) {
            throw new Error("Chat admission omitted its worker-prepared startup view.");
          }
          if (!transcript.onActivePath || transcript.activeLeafEntryId !== expectedLeafEntryId) {
            refuseEarly("active-leaf-changed");
          }
          if (
            !transcript.anchors.some(({ entryId }) => entryId === earlyAdmission.lastSeenMessageId)
          ) {
            refuseEarly("last-seen-message-changed");
          }
        }
        if (entry && !latestEntry) {
          throw new Error(`Session "${sessionKey}" was deleted while starting work. Retry.`);
        }
        if (!earlyAdmission && p.queueMode !== "steer" && expectedLeafEntryId !== undefined) {
          assertExpectedLeafActive(latestSession, expectedLeafEntryId);
        }
        // Check the leaf first for typed errors; a reset must never redirect this request.
        if (backingSessionId && latestSessionId !== backingSessionId) {
          throw new Error(`Session "${sessionKey}" changed while starting work. Retry.`);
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
        if (!earlyAdmission) {
          replyTargets ??= captureChatSendReplyTargets(
            request,
            steer.target,
            admittedRunAbort.entry,
          );
        }
        if (request.goalOperation?.action === "start" && !latestEntry && !requestedSessionId) {
          const prepared = preparedGoalEntry!;
          initialSessionEntry = prepared.entry;
          assertInitialSkillSelection = prepared.assertSkillSelection;
          admittedSessionId = initialSessionEntry.sessionId;
        }
        if (context.workerSessionPlacementService !== placementService) {
          throw new Error("Worker placement owner changed during chat admission; retry.");
        }
        const placementChanged = preparedPlacement?.sessionId !== admittedSessionId;
        if (placementService && placementChanged) {
          // Local input needs placement facts outside this synchronous reader.
          refreshPlacement = true;
          return;
        }
        const preparedRead = preparedPlacement?.facts.prepareRead();
        if (preparedRead) {
          pendingPlacementRead = observeChatSendWork(preparedRead);
          return;
        }
        const placement = preparedPlacement?.facts.current();
        const acpMeta = acp?.meta ?? null;
        runtimeGoal = resolveRuntimeGoalAdmission(params, latestSession, placement, acpMeta);
        const localInput =
          !runtimeGoal &&
          isLocalChatInputAdmission(params, latestSession, initialSessionEntry, placement, acpMeta);
        const input = admittedRunAbort.entry?.input;
        // The mailbox sequence was assigned before yielding. An active owner is
        // not queued; earlier preparing, injecting or waiting inputs keep FIFO.
        const active = input?.mailbox.owner.active;
        const olderInput = input?.mailbox.entries.some(
          (other) =>
            other.sequence < input.sequence &&
            other.phase !== "consumed" &&
            !other.retirementRequested &&
            !other.abortSignal.aborted &&
            (!active || other.claim?.operation !== active),
        );
        if (earlyAdmission) {
          if (decideEarly && (olderInput || retainedQueue?.rows.length)) {
            refuseEarly("older-queued-input");
          }
          earlyInterruptCapture = undefined;
          replyTargets = { expectedActiveReplyOperation: active, target: undefined };
          if (
            decideEarly &&
            active &&
            !olderInput &&
            !request.humanAddressed &&
            !request.participating
          ) {
            if (earlyAdmission.followUpMode === "steer") {
              replyTargets.target = captureReplyMessageInjectionTarget(active);
              if (!replyTargets.target) {
                refuseEarly("active-steer-unavailable");
              }
            } else if (earlyAdmission.followUpMode === "interrupt") {
              // Never capture the queue or a later operation, even if this owner settles.
              earlyInterruptCapture = captureSessionControllerStop({ operations: [active] });
            }
          }
        }
        const idleForInput =
          (localInput || params.sessionCreate === true) &&
          !olderInput &&
          !retainedQueue?.rows.length &&
          replyTargets?.expectedActiveReplyOperation === undefined &&
          resolveProjectedAgentRunProgressState({
            agentId,
            sessionId: admittedSessionId,
            sessionKeys: [sessionKey],
          }) === undefined;
        localInputAdmission = localInput && idleForInput;
        commitInitialInput = params.sessionCreate === true && idleForInput;
        localGoalAdmission = Boolean(request.goalOperation && localInputAdmission);
        if (request.goalOperation && !localGoalAdmission && !runtimeGoal) {
          throw new SessionGoalOperationError(
            "invalid",
            "Goal start or resume requires an idle supported OpenClaw or Codex session with recoverable history and a matching execution placement.",
          );
        }
      }).catch((error: unknown) => {
        if (isSessionTranscriptProjectionUnavailableError(error)) {
          // Cancellation still owns the outcome when worker preparation cannot finish.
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
      // End row consumption before joining the native writer; retain FIFO and recheck authority.
      currentPhase?.mark("detail.admission.placement_refresh");
      await pendingPlacementRead();
    }
    return refreshPlacement ? commitChatWorkAdmission(acp) : undefined;
  };

  let capturedOperator: Awaited<ReturnType<typeof prepareChatSendInterruptAdmission>>["operator"];
  let releaseCapturedOperator = () => {};
  let interruptedActiveRun = false;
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
    gatewayWorkAdmission = await beginSessionEffect({
      agentId,
      sourceInput: admittedRunAbort.entry?.input,
      isSettling: () => admittedRunAbort.entry?.adapter.terminalOutcomeObserved === true,
      target: sessionTarget,
      storeWriterIdentities: [sessionKey, session.sessionTarget.storeKey],
      assertAllowed: () => {
        params.assertCurrent?.();
        assertSessionTargetCurrent();
        assertChatSendExclusiveAdmission(request, session);
      },
      revalidateAllowed: async () => {
        admissionPhase?.finish();
        using _ = diagnostics?.scope("detail.admission.revalidate");
        return await commitChatWorkAdmission(acp);
      },
      onInterrupt: (reason) => {
        admittedRunAbort.controller.abort(reason);
      },
    });
    if ((runtimeGoal || request.activeSteer) && !capturedOperator.authority) {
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
    if (
      (runInterruptCapture || earlyInterruptCapture) &&
      !retainedRequestConflict &&
      !reservationSuperseded &&
      isPendingReservationCurrent() &&
      admittedRunAbort.registered
    ) {
      interruptedActiveRun = preparedInterrupt.interrupt(
        earlyInterruptCapture ?? runInterruptCapture,
      );
    }
  } catch (err) {
    const pendingReservationAtFailure = reservation.read();
    reservation.clear();
    admittedRunAbort.cleanup();
    gatewayWorkAdmission?.release();
    releaseCapturedOperator();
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
    // Transfer immutable input identity before retiring the pending reservation.
    // It survives transient pre-ACK failures without inventing a successful response.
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
  // Abandoned preparation discards media only while no transcript or pending
  // input retains it. Dispatch disarms this cleanup before taking custody, so
  // admission cleanup cannot race its persistence or final media disposal.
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
  claimAgentRunContext(clientRunId, {
    agentId: selectedAgent.agentId ?? agentId,
    sessionKey,
    sessionId: admittedSessionId,
    lifecycleGeneration,
    ...progressCardRefreshRunProjection(request.systemInputProvenance),
  });

  return {
    ok: true as const,
    value: {
      activeRunAbort: admittedRunAbort,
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
      finishAbortedChatSend: () =>
        publishAbortedChatSend({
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
      // Only a bound question takes a default Send off its normal dispatch path.
      messageInjectionTarget:
        request.activeSteer || p.queueMode === "steer" || earlyAdmission || replaceQuestion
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
      localGoalAdmission,
      localInputAdmission,
      commitInitialInput,
      runtimeGoal,
      setDiscardAbandonedPreparedMedia: setDiscardPreparedMedia,
    },
  };
}

type ChatSendAdmissionResult = Awaited<ReturnType<typeof admitChatSend>>;
export type AdmittedChatSend = Extract<ChatSendAdmissionResult, { ok: true }>["value"];
