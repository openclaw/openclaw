import { performance } from "node:perf_hooks";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../../agents/prepared-model-runtime-generation-scope.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  resolveEffectiveReplyRoute,
  resolveReplyRecoveryRoute,
} from "../../auto-reply/reply/effective-reply-route.js";
import { recordGoalStarter } from "../../auto-reply/reply/goal-continuation.js";
import { prepareCommandTranscriptInput } from "../../config/sessions/command-transcript.js";
import { deriveSessionGoalStartId } from "../../config/sessions/goals-operation-policy.js";
import {
  mutateSessionGoal,
  type SessionGoalOperationResult,
} from "../../config/sessions/goals-operations.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import { resolveRestartResumeScope } from "../../config/sessions/session-restart-resume-scope.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  emitDiagnosticsTimelineEvent,
  withDiagnosticsTimelineObserver,
} from "../../infra/diagnostics-timeline.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import { recordSessionCreated } from "../../sessions/session-created.js";
import { captureSourcePolicy } from "../../sessions/source-policy.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import {
  getUserTurnTranscriptAdmissionOwner,
  readUserTurnRequesterOrigin,
} from "../../sessions/user-turn-transcript-admission.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { continueAgentInputRecovery } from "../../state/agent-database-preparation-context.js";
import { resolveChatAbortDiagnosticReason } from "../chat-abort-diagnostics.js";
import { acceptGatewayDeviceSourceAuthority } from "../device-revocation.js";
import { readGatewayRequestAdmission } from "../operator-admission.js";
import {
  captureChatRunRecoveryStart,
  captureOrdinaryOperatorRecoverySource,
  captureOwnerRelaySource,
  isRecoverableChatInput,
} from "../operator-run-recovery-source.js";
import { runOutsideOperatorToolGatewayAuthority } from "../operator-tool-gateway-authority.js";
import {
  isReplayedUserInput,
  readQueuedChatInputAdmission,
} from "../queued-chat-input-admission.js";
import { chatAbortPendingInputEndCause } from "../server-chat-state.js";
import { deriveGatewaySessionLifecycleSnapshot } from "../session-lifecycle-projection.js";
import { recordSessionOperatorSource } from "../session-operator-sources.js";
import { resolveSessionChildController } from "../session-utils-core.js";
import { invalidateSkillAuthoringForOtherRequester } from "../skill-library-authoring.js";
import { finishActiveSteerInput } from "./chat-send-active-steer.js";
import { startChatDispatch } from "./chat-send-agent-dispatch.js";
import type { StartChatDispatchParams } from "./chat-send-agent-dispatch.types.js";
import {
  bindChatSendPreparedMediaCustody,
  prepareChatSendAttachments,
} from "./chat-send-attachments.js";
import { createChatSendDashboardAuthority } from "./chat-send-dashboard-authority.js";
import { readChatSendDiagnostics, startChatSendDiagnostics } from "./chat-send-diagnostics.js";
import { handleChatSendSetupError } from "./chat-send-dispatch-errors.js";
import type { ChatSendExternalAuthorityAdmission } from "./chat-send-external-authority-contract.js";
import { requiresRuntimeApprovedChatInput } from "./chat-send-local-input.js";
import {
  createChatSendMessageInjectionStarter,
  prepareChatSendSteerDocumentContext,
} from "./chat-send-message-injection.js";
import type { ChatSendInternalOptions } from "./chat-send-options.js";
import { holdReplacedQueuedInput } from "./chat-send-replace-queued.js";
import { isChatSendTextCommand } from "./chat-send-request.js";
import {
  readChatSendRetryComparison,
  respondRecordedChatSend,
} from "./chat-send-retry-comparison.js";
import { createChatSendSessionInitialization } from "./chat-send-session-binding.js";
import { assertAdoptedChatSendSessionSettings } from "./chat-send-session-settings.js";
import { prepareAndAdmitChatSend } from "./chat-send-setup.js";
import type { ChatSendStorage } from "./chat-send-storage.js";
import { prepareChatSendUserTurn } from "./chat-send-user-turn.js";
import { createChatSendPendingInputAdmission } from "./chat-send-work-admission.js";
import { prepareChatSendAckTiming } from "./chat-server-timing.js";
import { createGatewayChatUserTurnController } from "./chat-user-turn-recorder.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { publishCommittedSessionGoalChange } from "./session-goal-change.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function handleChatSendWithStorage(
  handlerOptions: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
  externalAuthorityAdmission?: ChatSendExternalAuthorityAdmission,
  options?: ChatSendInternalOptions,
  storage?: ChatSendStorage,
): Promise<void> {
  const { req, respond, context, client, hasCurrentClientAuthority, sessionMutationCommitGuard } =
    handlerOptions;
  const { sessionMutationAuthorization } = handlerOptions;
  const releaseOperatorSource = client?.internal?.operatorRunAuthority?.retain?.();
  const releaseSharing =
    sessionMutationAuthorization?.takeRelease?.() ?? sessionMutationAuthorization?.release;
  const releaseSessionAuthorization = () => {
    try {
      releaseSharing?.();
    } finally {
      releaseOperatorSource?.();
    }
  };
  using diagnostics =
    readChatSendDiagnostics(handlerOptions) ?? startChatSendDiagnostics(context.logGateway);
  const setup = await prepareAndAdmitChatSend(
    handlerOptions,
    onAdmissionOwned,
    { ...options, sessionCreate: req.method === "sessions.create" },
    diagnostics,
    storage ? () => storage.release() : undefined,
  ).catch((error: unknown) => {
    releaseSessionAuthorization?.();
    throw error;
  });
  if (!setup) {
    releaseSessionAuthorization?.();
    return;
  }
  storage?.retain();
  const { request, session, admission } = setup;
  const requestAuthority = readGatewayRequestMutationAuthority(handlerOptions);
  admission.setPendingInputCleanup(() => releaseSessionAuthorization?.());
  const finishDecision = handlerOptions.takeSessionInterventionDecision?.();
  using admittedCleanup = {
    dispatched: false,
    [Symbol.dispose]() {
      if (!this.dispatched) {
        finishDecision?.();
        admission.cleanupAdmittedRun();
      }
    },
  };
  const { systemInputProvenance } = request;
  const { clientRunId, cfg, storePath, entry, sessionKey, sessionRoutingChanged, selectedAgent } =
    session;
  const {
    activeRunAbort,
    admittedSessionId,
    chatSendTraceAttributes,
    finishAbortedChatSend,
    lifecycleGeneration,
    messageInjectionTarget,
    replaceQuestion,
  } = admission;
  const queuedInputAdmission = readQueuedChatInputAdmission(clientRunId);
  queuedInputAdmission?.onAdmitted?.();
  diagnostics.setRunIdentity(admittedSessionId, clientRunId);
  const { replacesQueued } = request.p;
  using replaced = replacesQueued
    ? await holdReplacedQueuedInput(handlerOptions, replacesQueued, admission.sourceRef.input, {
        agentId: session.agentId,
        sessionKey,
        sessionId: admittedSessionId,
        storePath,
      }).catch((error: unknown) => {
        clearAgentRunContext(clientRunId, lifecycleGeneration);
        throw error;
      })
    : undefined;
  if (replacesQueued && !replaced) {
    clearAgentRunContext(clientRunId, lifecycleGeneration);
    return;
  }
  const phase = diagnostics.scope("attachments");
  const preparedAttachments = await prepareChatSendAttachments({
    ...setup,
    client,
    respond,
    context,
  });
  if (!preparedAttachments.ok) {
    return;
  }
  const bindPreparedMediaRecorder = bindChatSendPreparedMediaCustody({
    admission,
    attachments: preparedAttachments.value,
  });
  const settleInterruptedPreparation = () => {
    if (activeRunAbort.controller.signal.aborted) {
      finishAbortedChatSend("preparing");
    } else if (sessionRoutingChanged(context.getRuntimeConfig())) {
      admission.rejectSessionRoutingChanged();
    } else {
      return false;
    }
    return true;
  };
  if (settleInterruptedPreparation()) {
    return;
  }
  const { imageOrder, prepareAttachmentsMs } = preparedAttachments.value;
  phase?.mark("authority");
  const limitSourceKey = resolveSessionLimitSource(entry).sessionKey;
  const externalAdmissionParams = {
    runId: clientRunId,
    sessionKey,
    spawnedBy: limitSourceKey,
    isUncontrolledDashboardChild: Boolean(
      entry &&
      limitSourceKey &&
      parseAgentSessionKey(sessionKey)?.rest.startsWith("dashboard:") &&
      !resolveSessionChildController(sessionKey, entry),
    ),
    client,
    inputProvenance: systemInputProvenance,
    grant: admission.operatorAuthority?.grant,
    operatorAuthority: admission.operatorAuthority,
    hasExplicitOrigin: request.explicitOrigin !== undefined,
    hasRestoredCronContinuation: entry?.cronRunContinuation !== undefined,
    isIncognitoEntry: entry?.incognito === true,
    isSystemGenerated:
      request.suppressCommandInterpretation || request.systemProvenanceReceipt !== undefined,
    turnKind: request.turnKind,
  };
  const plainParticipantInput =
    request.participating &&
    !request.p.suppressCommandInterpretation &&
    !request.activeSteer &&
    !request.systemProvenanceReceipt &&
    !request.systemInputProvenance;
  const cronCreatorAuthority = externalAuthorityAdmission?.resolve({
    ...externalAdmissionParams,
    isSystemGenerated:
      (externalAdmissionParams.isSystemGenerated && !plainParticipantInput) ||
      Boolean(request.activeSteer && externalAdmissionParams.hasRestoredCronContinuation),
  });

  const admissionStartedAt = Date.now();
  const { commitInitialInput } = admission;
  let commitFreshInput = admission.localInputAdmission || commitInitialInput;
  let inputAdmissionAttempted = false;
  let committedInput: Parameters<typeof handleChatSendSetupError>[0]["committedInput"];
  let releaseBeforeDispatch: void | (() => void) = undefined;
  let dashboardAuthority: Awaited<ReturnType<typeof createChatSendDashboardAuthority>> | undefined;
  let setupFailure: unknown;
  try {
    const assertCustodyLifetimeCurrent = () => {
      admission.assertWorkAdmissionCurrent();
      if (sessionRoutingChanged(context.getRuntimeConfig())) {
        throw new Error("Session routing changed before input admission; refresh and retry.");
      }
    };
    let assertAcceptedInputCurrent: (() => void) | undefined;
    const pendingAdmission = createChatSendPendingInputAdmission({
      runId: clientRunId,
      expectedProfileId: req.expectedProfileId,
      sessionMutationAuthorization,
      sessionMutationCommitGuard,
      assertCustodyLifetimeCurrent,
      assertClientUploadAllowed: admission.assertClientUploadAllowed,
    });
    const assertUnacceptedInputCurrent = composeSessionSourceAssertion(
      [sessionMutationCommitGuard],
      (assertSource) => {
        admission.assertClientUploadAllowed?.();
        assertCustodyLifetimeCurrent();
        if (commitFreshInput) {
          sessionMutationAuthorization?.assertCurrent();
        }
        assertSource();
      },
    );
    const assertInputAdmissionCurrent = createDynamicSessionSourceAssertion(
      () => assertAcceptedInputCurrent ?? assertUnacceptedInputCurrent,
      () => {
        throw new Error("Chat input custody changed before admission");
      },
    );
    assertInputAdmissionCurrent();
    const userTurn = createGatewayChatUserTurnController({
      ...(isChatSendTextCommand(request)
        ? {
            commandTranscriptInput: {
              text: await prepareCommandTranscriptInput(request.rawMessage),
            },
          }
        : {}),
      ...setup,
      client,
      commitInitialInput,
      recordingRevision: preparedAttachments.value.recordingRevision,
      transcript: options?.transcript,
      startedAt: admissionStartedAt,
      warn: (message) => context.logGateway.warn(message),
      mentionInbox: context.mentionInbox,
      assertOriginalInputCommit: composeSessionSourceAssertion([
        assertInputAdmissionCurrent,
        commitInitialInput ? sessionMutationAuthorization?.assertCurrent : undefined,
      ]),
    });
    const {
      persist: persistUserTurnTranscript,
      recorder: userTurnRecorder,
      replyContextFieldsPromise,
    } = userTurn;
    let needsSessionCreationBinding = !entry;
    const withUserTurnInputPublication = <T>(run: () => Promise<T>) =>
      admission.withInputCommitPublication(run, (source, committedEntry) => {
        committedInput = {
          recorder: userTurnRecorder,
          sessionId: committedEntry.sessionId,
          lifecycleRevision: committedEntry.lifecycleRevision,
        };
        if (!entry) {
          sessionMutationAuthorization?.recordCreatedSession?.({
            agentId: session.agentId,
            sessionKey,
            storePath,
            sessionId: admittedSessionId,
            lifecycleRevision: committedEntry.lifecycleRevision,
            readSource: source,
            entry: committedEntry,
          });
          needsSessionCreationBinding = false;
        }
        assertAcceptedInputCurrent = pendingAdmission.assertAdmittedCurrent;
        admission.bindAcceptedInputAuthority(pendingAdmission.assertAdmittedCurrent);
      });
    const persistGatewayUserTurnTranscript = (
      ...args: Parameters<typeof persistUserTurnTranscript>
    ) =>
      withDiagnosticsTimelineObserver(diagnostics.observeSpan, () =>
        withUserTurnInputPublication(() => persistUserTurnTranscript(...args)),
      );
    const persistGatewayUserTurnTranscriptBestEffort = (
      ...args: Parameters<typeof userTurn.persistBestEffort>
    ) => withUserTurnInputPublication(() => userTurn.persistBestEffort(...args));
    bindPreparedMediaRecorder(userTurnRecorder);
    phase?.mark("preparation");
    const preparedUserTurn = prepareChatSendUserTurn({
      ...setup,
      attachments: preparedAttachments.value,
      client,
      logGateway: context.logGateway,
      getConfig: context.getRuntimeConfig,
      assertInputCurrent: assertInputAdmissionCurrent,
      userTurn,
    });
    const { ctx, isInternalTextSlashCommandTurn } = preparedUserTurn;
    commitFreshInput =
      !queuedInputAdmission &&
      ((commitInitialInput && !requiresRuntimeApprovedChatInput(client)) ||
        (admission.localInputAdmission &&
          (request.goalStart || request.p.queueMode !== "steer") &&
          !messageInjectionTarget &&
          !isInternalTextSlashCommandTurn &&
          userTurn.baseInput.display !== false &&
          (!systemInputProvenance || systemInputProvenance.kind === "external_user")));
    if (commitFreshInput) {
      admission.sourceRef.adapter.foregroundInput = true;
    }
    const inputAcceptance = context.dedupe.get(`chat:${clientRunId}`);
    admission.setPendingInputCleanup(async () => {
      try {
        const pending =
          userTurnRecorder.getPendingInputMessage?.() &&
          !userTurnRecorder.isPendingInputConsumed?.();
        const disposition = "cancelled";
        const signal = activeRunAbort.controller.signal;
        const reason = signal.aborted
          ? resolveChatAbortDiagnosticReason(signal, activeRunAbort.entry?.adapter)
          : undefined;
        const abortMarker = signal.aborted
          ? context.chatRunState.runs.get(clientRunId)?.abortMarker
          : undefined;
        await settleUserTurnPendingInput(
          userTurnRecorder,
          signal,
          setupFailure ?? signal.reason,
          reason === "delete",
          disposition,
          inputAcceptance?.effectAccepted === true || queuedInputAdmission !== undefined,
          chatAbortPendingInputEndCause(abortMarker, session),
        );
        if (pending && reason) {
          context.logGateway.info(`chat pending input aborted: ${reason} (${disposition})`, {
            runId: clientRunId,
            sessionKey,
            sessionId: admittedSessionId,
            agentId: selectedAgent.agentId,
            disposition,
            reason,
          });
        }
      } finally {
        dashboardAuthority?.release();
        releaseSessionAuthorization?.();
        void preparedUserTurn
          .discardUnreferencedMedia(userTurnRecorder.getPendingInputMessage?.())
          .catch((error: unknown) =>
            context.logGateway.warn(`Failed to discard unused chat media: ${String(error)}`),
          );
      }
    });
    phase?.mark("persist");
    const goalMutationTarget = {
      agentId: session.agentId,
      sessionKey,
      storePath,
      expectedSessionId: admittedSessionId,
      assertCurrent: assertInputAdmissionCurrent,
    };
    let goalResult: SessionGoalOperationResult | undefined;
    if (request.goalStart && !admission.initialSessionEntry?.goal) {
      const started = await mutateSessionGoal({
        ...goalMutationTarget,
        operation: {
          action: "start",
          operationId: clientRunId,
          goalId: deriveSessionGoalStartId(admittedSessionId, clientRunId),
          ...request.goalStart,
        },
      });
      goalResult = started.result;
      recordGoalStarter(
        { sessionKey, goalId: goalResult.goalId },
        admission.sourceRef.adapter.initiatingPersonalOperator,
      );
      if (started.sessionEntry) {
        await publishCommittedSessionGoalChange(context, {
          sessionKey,
          agentId: session.agentId,
          entry: started.sessionEntry,
          actor: gatewayClientSessionCreator(client),
          summary: "goal start",
        });
      }
    }
    let approvedInput: PersistedUserTurnMessage | undefined;
    const stageInput = Boolean(
      entry?.sessionId &&
      userTurn.baseInput.display !== false &&
      (!systemInputProvenance ||
        systemInputProvenance.kind === "external_user" ||
        options?.stageCreatedInput === true) &&
      !isInternalTextSlashCommandTurn &&
      !commitFreshInput,
    );
    if (replaced && !stageInput) {
      throw new Error("Only an ordinary follow-up message can replace a queued message.");
    }
    if (stageInput) {
      await replaced?.reservePlace(clientRunId, {
        agentId: session.agentId,
        sessionKey,
        storePath,
      });
      inputAdmissionAttempted = true;
      using stagePhase = diagnostics.scope("detail.persist.stage");
      const staged = await withDiagnosticsTimelineObserver(diagnostics.observeSpan, () =>
        userTurnRecorder.stageApproved?.({
          ...pendingAdmission,
          recoverQueuedInput: queuedInputAdmission?.recoverQueuedInput,
          replacesIdempotencyKey: replaced?.idempotencyKey,
          recoverySource: client?.internal?.agentToolCaller?.workerMessageOwner
            ? systemInputProvenance?.kind === "external_user" &&
              systemInputProvenance.sourceTool === "sessions_send"
              ? captureOwnerRelaySource(
                  admission.operatorAuthority,
                  client.internal.agentToolCaller,
                )
              : undefined
            : captureOrdinaryOperatorRecoverySource(admission.operatorAuthority),
        }),
      );
      stagePhase?.finish();
      if (userTurnRecorder.isPendingInputConsumed?.()) {
        const comparison = await readChatSendRetryComparison(session);
        assertInputAdmissionCurrent();
        admission.cleanupAdmittedRun();
        clearAgentRunContext(clientRunId, lifecycleGeneration);
        respondRecordedChatSend(respond, clientRunId, comparison);
        return;
      }
      if (!staged) {
        throw new Error("Chat input was not durably admitted; refresh and retry.");
      }
      assertAcceptedInputCurrent = pendingAdmission.assertAdmittedCurrent;
      admission.bindAcceptedInputAuthority(pendingAdmission.assertAdmittedCurrent);
      replaced?.commit();
      approvedInput = userTurnRecorder.getPendingInputMessage?.();
      emitSessionsChanged(
        context,
        { sessionKey, agentId: selectedAgent.agentId, reason: "send" },
        { accessChanged: false },
      );
    }
    if (commitFreshInput) {
      inputAdmissionAttempted = true;
      if (!isInternalTextSlashCommandTurn) {
        admission.sourceRef.adapter.sessionLifecycleState = "started";
      }
      using transcriptPhase = diagnostics.scope("detail.persist.transcript");
      const recoveryEntry = admission.initialSessionEntry ?? entry;
      const persistedUserTurn = await persistGatewayUserTurnTranscript({
        sessionLifecyclePatch: isInternalTextSlashCommandTurn
          ? undefined
          : {
              ...deriveGatewaySessionLifecycleSnapshot({
                event: { runId: clientRunId, ts: admissionStartedAt, data: { phase: "start" } },
              }),
              activeWriterRunId: clientRunId,
              lifecycleRunId: clientRunId,
              lifecycleRestartScope: resolveRestartResumeScope(),
              ...(isRecoverableChatInput(systemInputProvenance, recoveryEntry) &&
                captureChatRunRecoveryStart({
                  runId: clientRunId,
                  sessionKey,
                  entry: recoveryEntry,
                  authority: admission.operatorAuthority,
                  route: resolveReplyRecoveryRoute(
                    ctx,
                    resolveEffectiveReplyRoute({ ctx, entry: recoveryEntry }),
                  ),
                  sourcePolicy: captureSourcePolicy(
                    {
                      settings: {
                        permissionMode: recoveryEntry?.permissionMode,
                        toolOverrides: recoveryEntry?.toolOverrides,
                      },
                    },
                    readUserTurnRequesterOrigin(userTurnRecorder),
                  ),
                  memoryImport: request.toolBindings?.knowledge_scribe,
                })),
              lastRunId: undefined,
              lastInteractionAt: admissionStartedAt,
            },
      });
      transcriptPhase?.finish();
      approvedInput = persistedUserTurn?.message;
      if (!persistedUserTurn) {
        throw new Error("Chat input was not durably admitted; refresh and retry.");
      }
      const createdGoal = admission.initialSessionEntry?.goal;
      if (createdGoal && persistedUserTurn.sessionEntry) {
        await recordSessionCreated(session.cfg, {
          sessionKey,
          agentId: session.agentId,
          entry: persistedUserTurn.sessionEntry,
        });
        recordGoalStarter(
          { sessionKey, goalId: createdGoal.id },
          admission.sourceRef.adapter.initiatingPersonalOperator,
        );
        await publishCommittedSessionGoalChange(context, {
          sessionKey,
          agentId: session.agentId,
          entry: persistedUserTurn.sessionEntry,
          actor: gatewayClientSessionCreator(client),
          summary: "goal start",
        });
      }
      if (lifecycleGeneration !== getAgentEventLifecycleGeneration()) {
        if (activeRunAbort.entry) {
          activeRunAbort.entry.adapter.abortStopReason = "restart";
        }
        activeRunAbort.controller.abort(createAgentRunRestartAbortError());
      }
      if (activeRunAbort.controller.signal.aborted) {
        finishAbortedChatSend();
        return;
      }
      if (sessionRoutingChanged(context.getRuntimeConfig())) {
        admission.rejectSessionRoutingChanged();
        return;
      }
    }
    const interruptedActiveRun =
      admission.interruptedActiveRun ||
      ((stageInput || commitFreshInput) && admission.interruptAfterRecording?.());
    await recordSessionOperatorSource({
      agentId: session.agentId,
      sessionKey,
      storePath,
      authority: admission.operatorAuthority,
      log: context.logGateway,
    });
    const agentInput = approvedInput ?? (await userTurnRecorder.resolveMessage());
    if (agentInput) {
      preparedUserTurn.applyApprovedText(
        extractTextFromChatContent(agentInput.content, {
          joinWith: "\n",
          normalizeText: (value) => value,
        }) ?? "",
      );
    }

    using dashboardPhase = diagnostics.scope("detail.persist.authority");
    dashboardAuthority = await createChatSendDashboardAuthority({
      admission,
      session,
      client,
      context,
      sessionMutationAuthorization,
      externalAuthorityAdmission,
      externalAdmissionParams,
    });
    dashboardPhase?.finish();
    const assertDashboardReadCurrent = dashboardAuthority.assertReadCurrent;
    dashboardAuthority.bindPromptRecorder(userTurnRecorder);
    phase?.mark("preparation");
    if (messageInjectionTarget) {
      invalidateSkillAuthoringForOtherRequester(
        sessionKey,
        client?.internal?.syntheticClient ? undefined : client?.authenticatedUserProfile?.profileId,
      );
    }
    const steerDocumentContext = await prepareChatSendSteerDocumentContext({
      steering: Boolean(messageInjectionTarget),
      isInternalTextSlashCommandTurn,
      ctx,
      cfg: session.cfg,
    });
    if (settleInterruptedPreparation()) {
      return;
    }
    const beginCapturedMessageInjection = createChatSendMessageInjectionStarter({
      diagnostics,
      finishDecision,
      operatorAuthority: admission.operatorAuthority,
      ownerRequesterOrigin: readGatewayRequestAdmission(client).grant.owner
        ? userTurn.baseInput.requesterOrigin
        : undefined,
      target: messageInjectionTarget,
      sourceRef: admission.sourceRef,
      abortSignal: activeRunAbort.controller.signal,
      request,
      session,
      admittedSessionSettings: admission.admittedSessionSettings,
      turn: preparedUserTurn,
      offloadedRefs: preparedAttachments.value.offloadedRefs,
      imageOrder,
      documentContext: steerDocumentContext,
      userTurnTranscriptRecorder: userTurnRecorder,
      replaceQuestion,
      replyContext: replyContextFieldsPromise,
      logGateway: context.logGateway,
      assertCurrent:
        req.expectedProfileId === undefined &&
        !admission.assertClientUploadAllowed &&
        !isProgressCardRefreshInputProvenance(systemInputProvenance)
          ? undefined
          : assertInputAdmissionCurrent,
    });
    phase?.mark("effects");
    const { serverTiming, chatSendTiming, ackReadyEvent } = prepareChatSendAckTiming({
      client,
      request,
      session,
      prepareAttachmentsMs,
      chatSendTraceAttributes,
    });
    if (options?.beforeDispatch) {
      assertInputAdmissionCurrent();
      releaseBeforeDispatch = await options.beforeDispatch({
        runId: clientRunId,
        assertCurrent: assertInputAdmissionCurrent,
        assertWorkAdmissionCurrent: () => {
          admission.assertClientUploadAllowed?.();
          admission.assertWorkAdmissionCurrent();
        },
      });
      assertInputAdmissionCurrent();
    }
    if (request.activeSteer) {
      await finishActiveSteerInput(setup, {
        context,
        ctx,
        userTurnRecorder,
        begin: beginCapturedMessageInjection,
        persist: persistGatewayUserTurnTranscriptBestEffort,
        assertCurrent: assertInputAdmissionCurrent,
        respond,
      });
      return;
    }
    context.addChatRun(clientRunId, {
      chatSend: true,
      sessionKey,
      agentId: selectedAgent.agentId,
      clientRunId,
      ...(chatSendTiming ? { chatSendTiming } : {}),
      senderConnId: client?.connId,
    });
    const receipt = userTurnRecorder.getAdmissionReceipt?.();
    const ackPayload = {
      ...goalResult,
      runId: clientRunId,
      status: "started" as const,
      ...(receipt ? { messageSeq: receipt.activeMessagePosition + 1 } : {}),
      ...(interruptedActiveRun ? { interruptedActiveRun: true } : {}),
      ...(serverTiming ? { serverTiming } : {}),
    };
    emitDiagnosticsTimelineEvent(ackReadyEvent(ackPayload.status), { config: cfg });
    assertInputAdmissionCurrent();
    admission.setDiscardAbandonedPreparedMedia(undefined);
    phase?.mark("response");
    admission.markInputAccepted(!stageInput && !commitFreshInput);
    getUserTurnTranscriptAdmissionOwner(userTurnRecorder)?.markInputAccepted();
    assertAcceptedInputCurrent ??= pendingAdmission.assertAdmittedCurrent;
    if (requestAuthority.family === "worker") {
      acceptGatewayDeviceSourceAuthority(hasCurrentClientAuthority);
    }
    respond(true, ackPayload, undefined, { runId: clientRunId });
    void admission.claimedImage?.release().catch(() => {
      context.logGateway.warn("Failed to remove a staged chat photo; cleanup will retry on expiry");
    });
    phase?.finish();
    diagnostics.acknowledge();
    using dispatchHandoff = diagnostics.scope("detail.dispatch.accepted_handoff");
    context.recordClientActivity?.(client);
    const chatSendAckedAtMs = chatSendTiming?.ackedAtMs ?? performance.now();
    const goalId = goalResult?.goalId;
    releaseBeforeDispatch = undefined;
    const dispatch: StartChatDispatchParams = {
      ...setup,
      diagnostics,
      admissionStartedAt,
      attachments: preparedAttachments.value,
      client,
      context,
      toolsAllow: options?.toolsAllow,
      readCompletionError: options?.readCompletionError,
      deferWorkspaceBootstrap: options?.deferWorkspaceBootstrap,
      prepareAssistantTranscriptMessage: options?.prepareAssistantTranscriptMessage,
      skillLibrary: {
        sessionKey,
        owner: {
          client,
          context,
          sessionMutationCommitGuard: assertInputAdmissionCurrent,
          replayedUserInput:
            admission.operatorAuthority?.recoverySnapshot?.sourceIngress === "control-ui" &&
            isReplayedUserInput(clientRunId, client),
        },
        grant: admission.operatorAuthority?.grant,
      },
      cronCreatorAuthority,
      assertDashboardReadCurrent,
      getSessionInitializationOptions: createChatSendSessionInitialization({
        sessionKey,
        agentId: session.agentId,
        authorization: sessionMutationAuthorization,
        needsCreationBinding: needsSessionCreationBinding,
        assertAdoptedSessionSettings: (adoptedEntry) =>
          assertAdoptedChatSendSessionSettings({
            admitted: admission.admittedSessionSettings,
            entry: adoptedEntry,
            expectedPermissionMode: request.p.expectedPermissionMode,
            expectedToolOverrides: request.p.expectedToolOverrides,
          }),
        getSessionInitializationOptions: userTurn.getSessionInitializationOptions,
      }),
      externalAuthorityAdmission,
      injection: {
        finishDecision,
        settleGoalRefusal: goalId
          ? async () => {
              const paused = await mutateSessionGoal({
                ...goalMutationTarget,
                operation: { action: "pause", operationId: clientRunId, goalId },
              });
              if (paused.sessionEntry) {
                await publishCommittedSessionGoalChange(context, {
                  sessionKey,
                  agentId: session.agentId,
                  entry: paused.sessionEntry,
                  actor: gatewayClientSessionCreator(client),
                  summary: "goal pause",
                });
              }
              return "The Goal was saved and paused. Its objective wasn’t sent because collaborative steering is disabled for someone else’s reply. Resume the Goal when the session is idle.";
            }
          : undefined,
        beginCapturedMessageInjection,
        replyContextFieldsPromise,
      },
      timing: {
        chatSendAckedAtMs,
        chatSendTiming,
      },
      turn: preparedUserTurn,
      trackTitle: storage?.trackTitle,
      userTurn: {
        ...userTurn,
        persist: persistGatewayUserTurnTranscript,
        persistBestEffort: persistGatewayUserTurnTranscriptBestEffort,
      },
    };
    const start = () => startChatDispatch(dispatch);
    void runOutsidePreparedModelRuntimePluginGenerationScope(() =>
      withoutGatewayToolCallerIdentity(() =>
        runOutsideOperatorToolGatewayAuthority(() =>
          queuedInputAdmission ? continueAgentInputRecovery(sessionKey, start) : start(),
        ),
      ),
    );
    dispatchHandoff?.finish();
    admittedCleanup.dispatched = true;
  } catch (err) {
    finishDecision?.();
    setupFailure = err;
    dashboardAuthority?.release();
    releaseBeforeDispatch?.();
    if (
      commitFreshInput &&
      inputAdmissionAttempted &&
      !committedInput &&
      activeRunAbort.controller.signal.aborted &&
      admission.sourceRef.adapter.abortStopReason === "rpc"
    ) {
      finishAbortedChatSend();
      return;
    }
    await handleChatSendSetupError({
      cacheResult: !inputAdmissionAttempted,
      recording: request.normalizedAttachments.some(
        (attachment) => attachment.type === "native-audio",
      ),
      committedInput,
      admission,
      context,
      error: err,
      respond,
      session,
    });
  }
}
