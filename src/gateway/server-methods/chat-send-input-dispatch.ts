import { performance } from "node:perf_hooks";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../../agents/prepared-model-runtime-generation-scope.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { recordGoalStarter } from "../../auto-reply/reply/goal-continuation-return.js";
import { prepareCommandTranscriptInput } from "../../config/sessions/command-transcript.js";
import { lookupSessionGoalOperation } from "../../config/sessions/goals-operations-read.js";
import type { SessionGoalOperationResult } from "../../config/sessions/goals-operations.js";
import { sessionIsolationProfileId } from "../../config/sessions/session-entry-provenance.js";
import { resolveRestartResumeScope } from "../../config/sessions/session-restart-resume-scope.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  emitDiagnosticsTimelineEvent,
  withDiagnosticsTimelineObserver,
} from "../../infra/diagnostics-timeline.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import { recordSessionCreated } from "../../sessions/session-created.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveChatAbortDiagnosticReason } from "../chat-abort-diagnostics.js";
import { acceptGatewayDeviceSourceAuthority } from "../device-revocation.js";
import { captureQueuedOperatorRecoverySource } from "../operator-run-recovery-source.js";
import { runOutsideOperatorToolGatewayAuthority } from "../operator-tool-gateway-authority.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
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
import { acknowledgeRuntimeGoal } from "./chat-send-goal-ack.js";
import {
  createChatSendGoalCommitGuard,
  requiresRuntimeApprovedChatInput,
} from "./chat-send-goal-admission.js";
import {
  createChatSendMessageInjectionStarter,
  prepareChatSendSteerDocumentContext,
} from "./chat-send-message-injection.js";
import type { ChatSendInternalOptions } from "./chat-send-options.js";
import { isChatSendTextCommand } from "./chat-send-request.js";
import { readChatSendRetryComparison } from "./chat-send-retry-comparison.js";
import { createChatSendSessionInitialization } from "./chat-send-session-binding.js";
import { prepareAndAdmitChatSend } from "./chat-send-setup.js";
import { prepareChatSendUserTurn } from "./chat-send-user-turn.js";
import { createChatSendPendingInputAdmission } from "./chat-send-work-admission.js";
import { prepareChatSendAckTiming } from "./chat-server-timing.js";
import { createGatewayChatUserTurnController } from "./chat-user-turn-recorder.js";
import { isDirectGatewayChatUserTurn } from "./cron-creator-authority-admission.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { publishCommittedSessionGoalChange } from "./session-goal-change.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/** Owns input custody and ACK timing through the detached dispatch handoff. */
export async function handleChatSendWithStorage(
  handlerOptions: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
  externalAuthorityAdmission?: ChatSendExternalAuthorityAdmission,
  options?: ChatSendInternalOptions,
  storage?: { release(): void; retain(): void },
): Promise<void> {
  const { req, respond, context, client, hasCurrentClientAuthority, sessionMutationCommitGuard } =
    handlerOptions;
  const { sessionMutationAuthorization } = handlerOptions;
  // Prepared sharing facts keep their original source after the submitting turn closes.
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
  using admittedCleanup = {
    dispatched: false,
    [Symbol.dispose]() {
      if (!this.dispatched) {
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
    interruptedActiveRun,
    lifecycleGeneration,
    messageInjectionTarget,
    replaceQuestion,
  } = admission;
  diagnostics.setRunIdentity(admittedSessionId, clientRunId);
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
      finishAbortedChatSend();
    } else if (sessionRoutingChanged(context.getRuntimeConfig())) {
      admission.rejectSessionRoutingChanged();
    } else {
      return false;
    }
    return true;
  };
  // Attachment preparation can suspend; settle cancellation before the synchronous ACK path.
  if (settleInterruptedPreparation()) {
    return;
  }
  const { imageOrder, prepareAttachmentsMs } = preparedAttachments.value;
  phase?.mark("authority");
  const externalAdmissionParams = {
    runId: clientRunId,
    sessionKey,
    spawnedBy: entry?.spawnedBy,
    isUncontrolledDashboardChild: Boolean(
      entry?.spawnedBy &&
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
  // Participation disables slash commands on human input. It is not a system message
  // and must not erase that speaker’s personal edit grant. Keep dashboard read admission separate.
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
  let committedInput: { sessionId: string; lifecycleRevision?: string } | undefined;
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
    const goalCommitGuard = request.goalOperation
      ? createChatSendGoalCommitGuard({
          admission,
          session,
          client,
          context,
          sessionMutationAuthorization,
        })
      : undefined;
    const runtimeGoalCommitted = admission.runtimeGoal ? createDeferredCore() : undefined;
    const userTurn = createGatewayChatUserTurnController({
      ...(isChatSendTextCommand(request)
        ? {
            commandTranscriptInput: {
              text: await prepareCommandTranscriptInput(request.rawMessage),
            },
          }
        : {}),
      onMessagePersisted: runtimeGoalCommitted?.resolve,
      ...setup,
      client,
      commitInitialInput,
      transcript: options?.transcript,
      startedAt: admissionStartedAt,
      warn: (message) => context.logGateway.warn(message),
      mentionInbox: context.mentionInbox,
      assertOriginalInputCommit: composeSessionSourceAssertion([
        assertInputAdmissionCurrent,
        // Ordinary chat can bind a session created after request authorization.
        commitInitialInput ? sessionMutationAuthorization?.assertCurrent : undefined,
      ]),
      goalCommitGuard,
    });
    const {
      persist: persistUserTurnTranscript,
      recorder: userTurnRecorder,
      replyContextFieldsPromise,
    } = userTurn;
    let needsSessionCreationBinding = !entry;
    let ownerSession: SessionEntry | undefined = admission.admittedSessionEntry;
    const withUserTurnInputPublication = <T>(run: () => Promise<T>) =>
      admission.withInputCommitPublication(run, (source, committedEntry) => {
        committedInput = {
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
          ownerSession = committedEntry;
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
    // Retained inputs need queue custody even after the resume run has finished.
    commitFreshInput =
      !readQueuedChatInputAdmission(clientRunId) &&
      ((commitInitialInput && !requiresRuntimeApprovedChatInput(client)) ||
        (admission.localInputAdmission &&
          request.p.queueMode !== "steer" &&
          !messageInjectionTarget &&
          !isInternalTextSlashCommandTurn &&
          (admission.localGoalAdmission ||
            (userTurn.baseInput.display !== false &&
              (!systemInputProvenance || systemInputProvenance.kind === "external_user")))));
    const inputAcceptance = context.dedupe.get(`chat:${clientRunId}`);
    const queuedInputAdmission = readQueuedChatInputAdmission(clientRunId);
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
    let approvedInput: PersistedUserTurnMessage | undefined;
    const stageInput =
      admission.runtimeGoal ||
      Boolean(
        entry?.sessionId &&
        userTurn.baseInput.display !== false &&
        (!systemInputProvenance ||
          systemInputProvenance.kind === "external_user" ||
          options?.stageCreatedInput === true) &&
        !isInternalTextSlashCommandTurn &&
        !request.goalOperation &&
        !commitFreshInput,
      );
    if (stageInput) {
      // ACK transfers input custody. Persist approved source bytes before dispatch.
      inputAdmissionAttempted = true;
      using stagePhase = diagnostics.scope("detail.persist.stage");
      const staged = await withDiagnosticsTimelineObserver(diagnostics.observeSpan, () =>
        userTurnRecorder.stageApproved?.({
          ...pendingAdmission,
          recoverySource: captureQueuedOperatorRecoverySource(admission.operatorAuthority),
        }),
      );
      stagePhase?.finish();
      if (userTurnRecorder.isPendingInputConsumed?.()) {
        const comparison = await readChatSendRetryComparison(session);
        assertInputAdmissionCurrent();
        admission.cleanupAdmittedRun();
        clearAgentRunContext(clientRunId, lifecycleGeneration);
        respond(
          true,
          {
            runId: clientRunId,
            status: "ok",
            ...(comparison?.messageSeq !== undefined ? { messageSeq: comparison.messageSeq } : {}),
          },
          undefined,
          { cached: true, runId: clientRunId },
        );
        return;
      }
      if (!staged) {
        throw new Error("Chat input was not durably admitted; refresh and retry.");
      }
      // Committed input keeps its destination and cancellation fences, not the
      // submitting invocation's permission or transport checks.
      assertAcceptedInputCurrent = pendingAdmission.assertAdmittedCurrent;
      admission.bindAcceptedInputAuthority(pendingAdmission.assertAdmittedCurrent);
      approvedInput = userTurnRecorder.getPendingInputMessage?.();
      emitSessionsChanged(
        context,
        { sessionKey, agentId: selectedAgent.agentId, reason: "send" },
        { accessChanged: false },
      );
    }
    let goalResult: SessionGoalOperationResult | undefined;
    if (commitFreshInput) {
      inputAdmissionAttempted = true;
      using transcriptPhase = diagnostics.scope("detail.persist.transcript");
      // Accepted plain input must survive a crash during hooks, before runtime start.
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
              lastRunId: undefined,
              lastInteractionAt: admissionStartedAt,
            },
      });
      transcriptPhase?.finish();
      approvedInput = persistedUserTurn?.message;
      const goalOperation = request.goalOperation;
      if (goalOperation) {
        const mutation = persistedUserTurn?.sessionTurnMutationResult;
        goalResult = mutation?.result;
        if (!goalResult) {
          goalResult = await lookupSessionGoalOperation({
            sessionKey,
            storePath,
            agentId: session.agentId,
            expectedSessionId: admittedSessionId,
            operation: goalOperation,
          });
          assertInputAdmissionCurrent();
          goalCommitGuard?.assertCurrent();
        }
        if (goalResult && (!persistedUserTurn || mutation?.replayed)) {
          admission.cleanupAdmittedRun();
          clearAgentRunContext(clientRunId, lifecycleGeneration);
          respond(true, { ...goalResult, replayed: true }, undefined, {
            cached: true,
            runId: clientRunId,
          });
          return;
        }
        if (!goalResult || !persistedUserTurn?.sessionEntry) {
          throw new Error("Goal and its input were not durably admitted.");
        }
        if (goalOperation.action === "start") {
          const starter = admission.sourceRef.adapter.initiatingPersonalOperator;
          recordGoalStarter({ sessionKey, goalId: goalResult.goalId }, starter);
        }
        if (admission.initialSessionEntry) {
          await recordSessionCreated(session.cfg, {
            sessionKey,
            agentId: session.agentId,
            entry: persistedUserTurn.sessionEntry,
          });
        }
        await publishCommittedSessionGoalChange(context, {
          sessionKey,
          agentId: session.agentId,
          entry: persistedUserTurn.sessionEntry,
          actor: gatewayClientSessionCreator(client),
          summary: `goal ${goalOperation.action}`,
        });
      }
      if (!persistedUserTurn) {
        throw new Error("Chat input was not durably admitted; refresh and retry.");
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
    // Steering and queued input never reach agent preparation; existing entries record here.
    await recordSessionOperatorSource({
      agentId: session.agentId,
      sessionKey,
      storePath,
      authority: admission.operatorAuthority,
      log: context.logGateway,
    });
    // Input the runtime commits later still resolves here, so its voice
    // transcript reaches the prompt before dispatch builds it.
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
      operatorAuthority: admission.operatorAuthority,
      target: messageInjectionTarget,
      sourceRef: admission.sourceRef,
      abortSignal: activeRunAbort.controller.signal,
      request,
      session,
      admittedSessionSettings: admission.admittedSessionSettings,
      turn: preparedUserTurn,
      imageOrder,
      documentContext: steerDocumentContext,
      userTurnTranscriptRecorder: userTurnRecorder,
      replaceQuestion,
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
    });
    const owner = admission.operatorAuthority;
    let bindOwnerSession: ((source: SessionEntry) => void) | undefined;
    if (
      context.isSessionOrchestrator?.(session.agentId) &&
      externalAuthorityAdmission &&
      owner?.grant.owner &&
      !owner.participationCeiling &&
      !isIncognitoSessionKey(sessionKey) &&
      isDirectGatewayChatUserTurn({
        ...externalAdmissionParams,
        resolvedSessionKey: sessionKey,
        isDirectExternalUser: true,
        isIncognito: false,
      })
    ) {
      bindOwnerSession = (source) => {
        if (
          source.createdVia === "operator" &&
          !source.createdActor?.delegatedBy &&
          sessionIsolationProfileId(source.createdActor) === owner.profileId &&
          !source.spawnedBy &&
          !source.parentSessionKey &&
          !source.sandbox &&
          !source.incognito
        ) {
          admission.sourceRef.adapter.createSessionsAsUser = {
            profileId: owner.profileId,
            assertCurrent: composeSessionSourceAssertion([
              admission.assertWorkAdmissionCurrent,
              assertInputAdmissionCurrent,
            ]),
          };
        }
      };
      if (ownerSession) {
        bindOwnerSession(ownerSession);
      }
    }
    // Only the recorder can attest transcript placement; custody and a started ACK cannot.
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
    // After the ACK, dispatch owns the turn: its error lifecycle persists the
    // user transcript (which references the media) on every path, so a
    // post-ACK cleanupAdmittedRun must not race that persist with a discard.
    assertInputAdmissionCurrent();
    admission.setDiscardAbandonedPreparedMedia(undefined);
    phase?.mark("response");
    admission.markInputAccepted(!stageInput && !commitFreshInput);
    getUserTurnTranscriptAdmissionOwner(userTurnRecorder)?.markInputAccepted();
    assertAcceptedInputCurrent ??= pendingAdmission.assertAdmittedCurrent;
    if (requestAuthority.family === "worker") {
      acceptGatewayDeviceSourceAuthority(hasCurrentClientAuthority);
    }
    if (!admission.runtimeGoal) {
      respond(true, ackPayload, undefined, { runId: clientRunId });
    }
    phase?.finish();
    diagnostics.acknowledge();
    using dispatchHandoff = diagnostics.scope("detail.dispatch.accepted_handoff");
    context.recordClientActivity?.(client);
    const chatSendAckedAtMs = chatSendTiming?.ackedAtMs ?? performance.now();
    // Dispatch owns execution from this point, including deferred and collected turns.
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
        bindOwnerSession,
        getSessionInitializationOptions: userTurn.getSessionInitializationOptions,
      }),
      externalAuthorityAdmission,
      injection: {
        beginCapturedMessageInjection,
        replyContextFieldsPromise,
      },
      timing: {
        chatSendAckedAtMs,
        chatSendTiming,
      },
      turn: preparedUserTurn,
      userTurn: {
        ...userTurn,
        persist: persistGatewayUserTurnTranscript,
        persistBestEffort: persistGatewayUserTurnTranscriptBestEffort,
      },
    };
    // Accepted input owns source authority, not the spawning turn's finite plugin lease.
    // Preserve the admitting Gateway while the child establishes its own runtime custody.
    const dispatched = runOutsidePreparedModelRuntimePluginGenerationScope(() =>
      withoutGatewayToolCallerIdentity(() =>
        runOutsideOperatorToolGatewayAuthority(() => startChatDispatch(dispatch)),
      ),
    );
    dispatchHandoff?.finish();
    admittedCleanup.dispatched = true;
    if (runtimeGoalCommitted) {
      await acknowledgeRuntimeGoal({
        dispatch,
        committed: runtimeGoalCommitted.promise,
        dispatched,
        ackPayload,
        respond,
      });
    }
  } catch (err) {
    setupFailure = err;
    dashboardAuthority?.release();
    releaseBeforeDispatch?.();
    await handleChatSendSetupError({
      // Uncommitted Goal admissions may retry with their original identity. Committed
      // outcomes replay from the durable receipt instead of this transient error cache.
      cacheResult: request.goalOperation === undefined && !inputAdmissionAttempted,
      committedInput,
      admission,
      context,
      error: err,
      respond,
      session,
    });
  }
}
