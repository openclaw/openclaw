import { performance } from "node:perf_hooks";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { isAgentRunResetAbortReason } from "../../agents/run-termination.js";
import { runWithAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { dispatchInboundMessageWithProjectedDispatcher } from "../../auto-reply/dispatch.js";
import type {
  GetReplyOptions,
  ReplyDispatchRun,
} from "../../auto-reply/get-reply-options.types.js";
import {
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import type { DispatchFromConfigResult } from "../../auto-reply/reply/dispatch-from-config.types.js";
import type { InternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import { REPLY_OPERATION_RUN_STATE } from "../../auto-reply/reply/reply-operation-run-state.js";
import {
  bindReplySourceInput,
  bindReplySourcePreparationRetry,
} from "../../auto-reply/reply/reply-source-binding.js";
import { captureInboundOwnerOrigin } from "../../auto-reply/reply/reply-tool-authority-inbound.js";
import { isInternalSourceReplyChannel } from "../../auto-reply/reply/source-reply-delivery-mode.js";
import { readMessageWorkContext } from "../../chat/work-context.js";
import { runWithoutSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import { amendSessionFailureNotice } from "../../config/sessions/session-run-failure-notice.js";
import { describeTranscriptCorrectionFailure } from "../../config/sessions/session-transcript-cold-error.js";
import { reserveAgentTerminalEvent } from "../../infra/agent-events.js";
import { runWithDashboardTurnTrace } from "../../infra/diagnostic-trace-propagation.js";
import {
  measureDiagnosticsTimelineSpan,
  withDiagnosticsTimelineObserver,
} from "../../infra/diagnostics-timeline.js";
import { withExecRequestTurn } from "../../infra/exec-request-context.js";
import { readPersistedMediaFacts } from "../../media/media-facts.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import { waitUnlessAborted } from "../../sessions/session-controller.lifecycle-observation.js";
import { hasEarlierWaitingInput } from "../../sessions/session-controller.mailbox-source.js";
import { trackSessionControllerSourceWork } from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  isRpcSourceRegistered,
} from "../../sessions/session-controller.rpc-sources.js";
import { getOperationBackendRunIds } from "../../sessions/session-controller.state.js";
import { producerCompletionByOperation } from "../../sessions/session-controller.storage.js";
import { isPersonInput } from "../../sessions/session-participant-input.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { withCurrentUserTurnInput } from "../../sessions/user-turn-transcript-runtime-context.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import { waitForChatAbortTerminalPersistence } from "../chat-abort-lifecycle-internal.js";
import { updateChatRunProvider } from "../chat-abort.js";
import { discardPreparedInboundMedia } from "../chat-attachments.js";
import { isRestoredInputPaused } from "../queued-chat-input-admission.js";
import { recordSessionOperatorSource } from "../session-operator-sources.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { prepareGatewaySkillLibraryTurn } from "../skill-library-authoring.js";
import { formatForLog } from "../ws-log.js";
import { buildAbortedChatSendPayload } from "./chat-abort-authorization.js";
import { armAbortedPartialFallback } from "./chat-aborted-partial.js";
import { broadcastChatDelta } from "./chat-broadcast.js";
import { projectChatCommandDisplay } from "./chat-command-display.js";
import type { WebchatReplyMediaRequesterContext } from "./chat-reply-media.js";
import type { StartChatDispatchParams } from "./chat-send-agent-dispatch.types.js";
import { scheduleChatDashboardSessionTitle } from "./chat-send-background.js";
import {
  readChatSendReplyPayload,
  type DeliveredChatSendReply,
} from "./chat-send-command-replies.js";
import { createChatSendDashboardReadAdmission } from "./chat-send-dashboard-authority.js";
import {
  createChatSendDispatchErrorLifecycle,
  resolveChatSendReturnedOutcome,
} from "./chat-send-dispatch-errors.js";
import { runChatSendExternalDispatch } from "./chat-send-external-dispatch.js";
import {
  createChatSendInjectionDisposition,
  finalizeAcceptedChatSendMessageInjection,
  settleChatSendMessageInjection,
} from "./chat-send-message-injection.js";
import { applyChatSendReplyContextFields } from "./chat-send-reply-context.js";
import { createChatSendReplyDispatch } from "./chat-send-reply-dispatch.js";
import { finalizeChatSendDispatchedReplies } from "./chat-send-reply-finalization.js";
import { createAcceptedChatSendRetry, waitForAcceptedChatSendRetry } from "./chat-send-retry.js";
import { finalizeChatSendSourceReplies } from "./chat-send-source-finalization.js";
import { registerChatSendToolEventRecipients } from "./chat-send-tool-event-recipients.js";
import { createChatSendTurnAdoptionLifecycle } from "./chat-send-turn-adoption.js";
import { applyChatSendManagedMedia } from "./chat-send-user-turn.js";
import { isChatSendSessionAwaitingResult } from "./chat-send-work-admission.js";
import {
  createOperatorChatSendServerTiming,
  roundedChatSendTimingMs,
} from "./chat-server-timing.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { prepareSessionWorkspace } from "./session-create-project.js";

const steeredRepliesLoader = createLazyImportLoader(
  () => import("../talk/relay/steered-replies.js"),
);

export function startChatDispatch(params: StartChatDispatchParams): Promise<void> {
  const { sourceRef } = params.admission;
  const { resolveGatewayContext } = params.context;
  return runWithDashboardTurnTrace(
    (runId) => {
      const operation = sourceRef.input.claim?.operation;
      return (
        (operation && getOperationBackendRunIds(operation)?.has(runId)) ||
        getRpcSourceForGateway(runId, resolveGatewayContext) === sourceRef
      );
    },
    () => dispatchChatInScope(params),
  );
}

function dispatchChatInScope(params: StartChatDispatchParams): Promise<void> {
  const {
    diagnostics,
    admissionStartedAt,
    admission,
    attachments,
    client,
    context,
    toolsAllow,
    deferWorkspaceBootstrap,
    skillLibrary,
    cronCreatorAuthority,
    assertDashboardReadCurrent,
    injection,
    request,
    session,
    turn,
    userTurn,
  } = params;
  const { imageOrder } = attachments;
  const progressRefresh = isProgressCardRefreshInputProvenance(request.systemInputProvenance);
  const {
    activeRunAbort,
    admittedSessionId,
    chatSendTraceAttributes,
    gatewayWorkAdmission,
    messageInjectionTarget,
    retainGatewayWorkAdmission,
  } = admission;
  const { agentId, cfg, clientRunId, expectedLeafEntryId, storePath, selectedAgent, sessionKey } =
    session;
  let { entry } = session;
  const { p, supportsTaskSuggestions } = request;
  const {
    accountId,
    ctx,
    isInternalTextSlashCommandTurn,
    managedMediaApplyMode,
    pluginBoundMediaPromise,
    queuedFollowupOwnerKey,
    replyOptionImages,
    replyOptionMedia,
  } = turn;
  const {
    persist: persistGatewayUserTurnTranscript,
    persistBestEffort: persistGatewayUserTurnTranscriptBestEffort,
    recorder: userTurnRecorder,
  } = userTurn;
  const { beginCapturedMessageInjection, replyContextFieldsPromise } = injection;
  let messageInjectionAttempt: Awaited<ReturnType<typeof beginCapturedMessageInjection>>;

  const titleTurn = createDeferredCore<readonly DeliveredChatSendReply[]>();

  let agentRunStarted = false;
  let replyDispatchRun: ReplyDispatchRun | undefined;
  const isRunCurrent = () =>
    !activeRunAbort.controller.signal.aborted && isRpcSourceRegistered(activeRunAbort.entry);
  const mediaRequester: WebchatReplyMediaRequesterContext = {
    ...ctx,
    ownerOrigin: captureInboundOwnerOrigin(ctx, sessionKey),
    participationCeiling: admission.operatorAuthority?.participationCeiling,
    ...(client?.internal?.agentToolCaller?.workerMessageOwner && {
      workerPermissions: { permissionMode: entry?.permissionMode },
    }),
  };
  const replyDispatch = createChatSendReplyDispatch({
    getRuntimeConfig: context.getRuntimeConfig,
    assertWorkCurrent: admission.assertWorkAdmissionCurrent,
    requesterContext: mediaRequester,
    accountId,
    prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    isAgentRunStarted: () => agentRunStarted,
    isRunCurrent,
    abortSignal: activeRunAbort.controller.signal,
    commandTurn: isInternalTextSlashCommandTurn,
    onCommandBlock: (text) => {
      const projection = projectChatCommandDisplay(
        { role: "assistant", content: [{ type: "text", text }], text },
        isInternalTextSlashCommandTurn ? p.message : undefined,
        client?.connId,
      );
      broadcastChatDelta({
        context,
        runId: clientRunId,
        sessionKey,
        agentId,
        text: typeof projection.message?.text === "string" ? projection.message.text : text,
        ...(projection.privateDisplay
          ? { privateDisplay: { ...projection.privateDisplay, deltaText: text } }
          : {}),
        isCurrent: isRunCurrent,
      });
    },
    getReplyDispatchRun: () => replyDispatchRun,
    logGateway: context.logGateway,
    session,
    userTurnRecorder,
  });
  const queuedFollowup = createChatSendTurnAdoptionLifecycle({
    requesterContext: mediaRequester,
    onStartGrant: (TurnGrant) => {
      mediaRequester.ownerOrigin = captureInboundOwnerOrigin({ ...ctx, TurnGrant }, sessionKey);
      mediaRequester.startConfig = context.getRuntimeConfig();
    },
    accountId,
    sourceRef: admission.sourceRef,
    context,
    runId: clientRunId,
    controller: activeRunAbort.controller,
    sessionKey,
    agentId: selectedAgent.agentId,
    ownerKey: queuedFollowupOwnerKey,
    ...(expectedLeafEntryId !== undefined ? { originatingLeafEntryId: expectedLeafEntryId } : {}),
    originatingChannel: admission.originatingRoute.originatingChannel,
    session,
    hasCronCreatorAuthority: cronCreatorAuthority !== undefined,
    suppressReplies: progressRefresh,
    readCompletionError: params.readCompletionError,
    releaseSourceWorkAdmission: admission.releaseSourceWorkAdmission,
    retainWorkAdmission: retainGatewayWorkAdmission,
    armOperatorRunCancellation: admission.armOperatorRunCancellation,
    retireOperatorRunCancellation: admission.retireOperatorRunCancellation,
    recordQueuedFailure: ({ error, notice }) =>
      notice
        ? dispatchErrorLifecycle.recordUnstartedFailure({ error, notice })
        : dispatchErrorLifecycle.recordCommittedFailure(),
    settleCommittedMedia: replyDispatch.settleBoundCommittedMedia,
  });
  const injectionDisposition = createChatSendInjectionDisposition(
    {
      controllerInput: admission.sourceRef.input,
      operatorAuthority: admission.operatorAuthority,
      turnAdoptionLifecycle: queuedFollowup.lifecycle,
      userTurnTranscriptRecorder: userTurnRecorder,
    },
    cfg.messages?.queue,
    params.injection.settleGoalRefusal,
  );
  let acceptedMessageInjection = false;
  const dispatchDisposition = {
    isSteered: () => acceptedMessageInjection || queuedFollowup.isSteered(),
    isEnqueued: queuedFollowup.isEnqueued,
    isTerminal: queuedFollowup.isTerminal,
  };
  const dispatchErrorLifecycle = createChatSendDispatchErrorLifecycle({
    admission,
    hasObservedSideEffects: () =>
      acceptedMessageInjection ||
      messageInjectionAttempt !== undefined ||
      replyDispatch.deliveredReplies.length > 0,
    injectionDisposition,
    context,
    isAgentRunStarted: () => agentRunStarted,
    isQueuedFollowupEnqueued: () => queuedFollowup.isEnqueued() || queuedFollowup.isTerminal(),
    persistUserTurnTranscript: persistGatewayUserTurnTranscript,
    session,
    userTurnRecorder,
    pendingInput: getUserTurnTranscriptAdmissionOwner(userTurnRecorder)?.pendingInput(),
    isReplyDispatchRun: () => replyDispatchRun !== undefined,
  });
  const retryDispatch = createAcceptedChatSendRetry({
    classify: dispatchErrorLifecycle.classifyFailure,
    waitForRetry: (error) =>
      waitForAcceptedChatSendRetry(
        { agentId, sessionKey, storePath },
        error,
        activeRunAbort.controller.signal,
      ),
  });
  bindReplySourcePreparationRetry(admission.sourceRef.input, retryDispatch);
  let waitingEntry = admission.admittedSessionEntry ?? admission.initialSessionEntry;
  const readWaitingEntry = () =>
    (waitingEntry =
      getSessionRowProjection(context)?.readCapabilityEntry({
        agentId,
        storePath,
        key: sessionKey,
      })?.entry ?? waitingEntry);
  runWithoutSessionActorStorage(() => {
    if (isRestoredInputPaused(session.clientRunId, readWaitingEntry())) {
      admission.sourceRef.input.paused = true;
    }
  });
  admission.sourceRef.input.chatAwaitsResult = () =>
    runWithoutSessionActorStorage(() =>
      isChatSendSessionAwaitingResult(session, readWaitingEntry()),
    );
  const {
    emit: emitServerTiming,
    emitFirstAssistant: emitFirstAssistantServerTiming,
    dispatchStartedAtMs,
  } = createOperatorChatSendServerTiming(params);
  emitServerTiming("dispatch-started");
  async function settleFailurePresentation() {
    const presentation = activeRunAbort.entry.adapter.chatFailurePresentation;
    if (!presentation?.event) {
      delete activeRunAbort.entry.adapter.chatFailurePresentation;
      return;
    }
    let notice: string | undefined;
    try {
      await waitForChatAbortTerminalPersistence(activeRunAbort.entry);
      delete activeRunAbort.entry.adapter.chatErrorDispatchOwned;
      const input = userTurnRecorder.getAdmissionReceipt();
      if (input && isRunCurrent()) {
        for (const { kind, input: delivered } of replyDispatch.deliveredReplies) {
          const payload = readChatSendReplyPayload(delivered);
          const rewrite = getReplyPayloadMetadata(payload)?.rewrittenFailure;
          if (
            kind !== "final" ||
            !rewrite ||
            !payload.text?.trim() ||
            payload.text === rewrite.originalText
          ) {
            continue;
          }
          notice = await amendSessionFailureNotice(
            input,
            presentation.event,
            { runId: rewrite.runId, notice: payload.text.trim() },
            admission.assertWorkAdmissionCurrent,
            session.readSource,
          );
          break;
        }
      }
    } catch (error) {
      context.logGateway.warn(
        describeTranscriptCorrectionFailure("webchat failure correction", error, formatForLog),
      );
    } finally {
      delete activeRunAbort.entry.adapter.chatFailurePresentation;
      presentation.resolve(isRunCurrent() ? notice : null);
    }
  }
  const dispatchAdmission = {
    run: async <T>(operation: () => Promise<T>) => {
      using admissionWait = diagnostics.scope("detail.dispatch.admission_wait");
      return await gatewayWorkAdmission.run(async () => {
        if (admission.pendingInputBarrier) {
          await waitUnlessAborted(admission.pendingInputBarrier, activeRunAbort.controller.signal);
          admission.assertWorkAdmissionCurrent();
          admission.sourceRef.adapter.authority?.assertCurrent?.();
        }
        admissionWait?.finish();
        phase?.mark("replyContext");
        if (replyContextFieldsPromise) {
          applyChatSendReplyContextFields(ctx, await replyContextFieldsPromise);
        }
        phase?.mark("runAdmission");
        using injectionPhase = diagnostics.scope("detail.run_admission.steer_prepare");
        messageInjectionAttempt = await withCurrentUserTurnInput(
          userTurnRecorder,
          beginCapturedMessageInjection,
        );
        injectionPhase?.mark("detail.run_admission.steer_settlement");
        using settlementWait = messageInjectionAttempt
          ? diagnostics.scope("detail.run_admission.steer_settlement.active_run_accept")
          : undefined;
        void messageInjectionAttempt?.acceptance.then(
          (accepted) =>
            accepted &&
            settlementWait?.mark("detail.run_admission.steer_settlement.active_run_commit"),
          () => {},
        );
        acceptedMessageInjection = await settleChatSendMessageInjection(messageInjectionAttempt);
        settlementWait?.finish();
        messageInjectionAttempt = await injectionDisposition.observe(messageInjectionAttempt);
        injectionPhase?.finish();
        try {
          return await (acceptedMessageInjection
            ? operation()
            : withCurrentUserTurnInput(userTurnRecorder, operation));
        } finally {
          await settleFailurePresentation();
        }
      });
    },
  };
  const dashboardReadAdmission = createChatSendDashboardReadAdmission({
    admission,
    session,
    assertDashboardReadCurrent,
  });
  const phase = diagnostics.scope("dispatch");
  const titleEntry = admission.admittedSessionEntry ?? admission.initialSessionEntry ?? entry;
  const titleScope = {
    agentId,
    cfg,
    context,
    sessionKey,
    storePath,
    admittedSessionId,
    admittedOccurrence: titleEntry && {
      sessionId: titleEntry.sessionId,
      lifecycleRevision: titleEntry.lifecycleRevision,
    },
    trackTitle: params.trackTitle,
    operatorAuthority: admission.operatorAuthority,
  };
  const titleInput = userTurn.titleInput;
  if (titleInput) {
    void titleInput.then(({ anchor, message }) => {
      if (anchor.sessionKey !== sessionKey) {
        return;
      }
      const attachmentsByRef = new Map(
        attachments.offloadedRefs.map((ref) => [
          ref.mediaRef,
          request.normalizedAttachments[ref.sourceIndex],
        ]),
      );
      const normalizedAttachments =
        readPersistedMediaFacts(message)?.flatMap(({ url, contentType }) => {
          const attachment = url && attachmentsByRef.get(url);
          return attachment ? [{ mimeType: contentType, content: attachment.content }] : [];
        }) ?? [];
      const rawMessage =
        readMessageWorkContext(message)?.text ??
        extractTextFromChatContent(message.content, {
          joinWith: "\n",
          normalizeText: (text) => text,
        }) ??
        "";
      scheduleChatDashboardSessionTitle(
        {
          ...titleScope,
          recordedInputStorePath: session.sessionTarget.storePath,
          confirmedRecording: Boolean(message["__openclaw"]?.chatSendRuntime?.recordingRevision),
          request: { rawMessage, normalizedAttachments },
        },
        titleTurn.promise,
        anchor,
      );
    });
  } else if (titleInput !== null) {
    scheduleChatDashboardSessionTitle(
      { ...titleScope, request },
      titleTurn.promise,
      userTurnRecorder.getAdmissionReceipt(),
    );
  }
  const dispatch = replyDispatch
    .runAgentMediaTranscript<DispatchFromConfigResult>(dispatchAdmission, () =>
      measureDiagnosticsTimelineSpan(
        "gateway.chat_send.dispatch_inbound",
        async () => {
          if (!acceptedMessageInjection) {
            admission.assertWorkAdmissionCurrent();
          }
          if (request.humanAddressed) {
            return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
          }
          let workspacePreparation: ReturnType<typeof prepareSessionWorkspace> | undefined;
          if (
            !acceptedMessageInjection &&
            entry &&
            (Object.hasOwn(entry, "pendingProjectGitUrl") || entry.pendingWorktree)
          ) {
            phase?.mark("worktree");
            session.entry = entry = { ...entry };
            workspacePreparation = prepareSessionWorkspace({
              admission,
              client,
              context,
              session,
            });
            using promptReadyWait = diagnostics.scope("detail.dispatch.workspace_prompt_ready");
            await workspacePreparation.promptReady;
            promptReadyWait?.finish();
            workspacePreparation.assertCurrent();
          }
          const assertWorkspaceRunOwnership = workspacePreparation?.assertCurrent;
          if (messageInjectionAttempt) {
            using _ = diagnostics.scope("detail.run_admission.steer_finalize");
            const injected = await finalizeAcceptedChatSendMessageInjection({
              attempt: messageInjectionAttempt,
              sourceRef: admission.sourceRef,
              context,
              ctx,
              persistUserTurnTranscriptBestEffort: persistGatewayUserTurnTranscriptBestEffort,
              session,
              startedAt: admissionStartedAt,
              target: messageInjectionTarget!,
            });
            assertWorkspaceRunOwnership?.();
            if (injected) {
              acceptedMessageInjection = true;
              return {
                queuedFinal: false,
                counts: { tool: 0, block: 0, final: 0 },
              };
            }
          }
          phase?.mark("preparation");
          const skillLibraryAuthoring = await prepareGatewaySkillLibraryTurn(
            skillLibrary,
            turn.prepareSessionCreation,
            () => phase?.mark("authoring"),
          );
          admission.assertWorkAdmissionCurrent();
          phase?.mark("preparation");
          const pluginBoundMedia = await pluginBoundMediaPromise;
          assertWorkspaceRunOwnership?.();
          applyChatSendManagedMedia(ctx, pluginBoundMedia, managedMediaApplyMode);
          phase?.mark("replyInitialization");
          const { adapter } = activeRunAbort.entry;
          const prepareFailurePresentation = (runId = clientRunId) => {
            if (
              !adapter.chatFailurePresentation &&
              !replyDispatchRun &&
              adapter.controlUiVisible !== false &&
              isInternalSourceReplyChannel(ctx) &&
              getRpcSourceForGateway(runId, context.resolveGatewayContext) ===
                admission.sourceRef &&
              getGlobalHookRunner()?.hasHooks("reply_payload_sending")
            ) {
              adapter.chatFailurePresentation = createDeferredCore<string | null | undefined>();
            }
          };
          prepareFailurePresentation();
          const onAgentRunStart: NonNullable<GetReplyOptions["onAgentRunStart"]> = (
            runId,
            _identity,
            options,
            transcriptStart,
          ) => {
            queuedFollowup.onRunStarted(runId);
            diagnostics.finish();
            replyDispatchRun = options;
            if (activeRunAbort.markExecutionStarted()) {
              admission.armOperatorRunCancellation();
              const source = activeRunAbort.entry;
              const operation = source.input.claim?.operation;
              const completed = operation && producerCompletionByOperation.get(operation);
              if (completed) {
                armAbortedPartialFallback({
                  context,
                  runId: clientRunId,
                  entry: source,
                  producer: { abortSignal: operation.abortSignal, completed },
                });
              }
            }
            agentRunStarted = true;
            replyDispatch.captureAgentTranscriptStart(runId, transcriptStart);
            if (
              !options &&
              getRpcSourceForGateway(runId, context.resolveGatewayContext) === admission.sourceRef
            ) {
              prepareFailurePresentation(runId);
            } else {
              delete adapter.chatFailurePresentation;
            }
            emitServerTiming(
              "agent-run-started",
              runId !== clientRunId ? { agentRunId: runId } : undefined,
              dispatchStartedAtMs,
            );
            registerChatSendToolEventRecipients(
              { client, context, sessionKey, selectedAgent, storePath },
              runId,
            );
            return options?.completionSource;
          };
          const dispatchInbound = () => {
            assertWorkspaceRunOwnership?.();
            const input = admission.sourceRef.input;
            const orderedSend =
              !p.queueMode &&
              input.steer?.timing === "after-tool" &&
              input.policy.mode === "steer" &&
              hasEarlierWaitingInput(input, isPersonInput(ctx));
            return dispatchInboundMessageWithProjectedDispatcher({
              ctx,
              cfg,
              toolsAllow,
              dispatcherOptions: replyDispatch.dispatcherOptions,
              onSessionMetadataChanges: (changes) =>
                changes.forEach((change) => emitSessionsChanged(context, change)),
              replyOptions: bindReplySourceInput<InternalGetReplyOptions>(
                {
                  [REPLY_OPERATION_RUN_STATE]: injectionDisposition.runState,
                  prepareAssistantTranscriptMessage:
                    replyDispatch.prepareAssistantTranscriptMessage,
                  ...(isInternalSourceReplyChannel(ctx)
                    ? {
                        resolveReplyDelivery: replyDispatch.resolveReplyDelivery,
                        resolveReplyDeliveryFacts: replyDispatch.resolveReplyDeliveryFacts,
                      }
                    : {}),
                  ...(admission.admittedSessionSettings
                    ? { admittedSessionSettings: admission.admittedSessionSettings }
                    : {}),
                  runId: clientRunId,
                  operatorAuthority: admission.operatorAuthority,
                  ...(toolsAllow?.length === 0 ? { disableTools: true } : {}),
                  deferWorkspaceBootstrap,
                  providerReviewAcknowledgment: request.providerReviewAcknowledgment,
                  dashboardReadAdmission,
                  skillLibraryAuthoring,
                  ...(cronCreatorAuthority
                    ? { cronCreatorAuthorityCapability: cronCreatorAuthority }
                    : {}),
                  ...(supportsTaskSuggestions
                    ? { taskSuggestionDeliveryMode: "gateway" as const }
                    : {}),
                  expectedActiveReplyOperation: admission.expectedActiveReplyOperation,
                  ...params.getSessionInitializationOptions(),
                  onSessionPrepared: (binding) => {
                    phase?.mark("preparation");
                    admission.onSessionPrepared(binding);
                    replyDispatch.notePreparedSession(binding);
                    if (!agentRunStarted) {
                      prepareFailurePresentation();
                    }
                    void recordSessionOperatorSource({
                      agentId,
                      sessionKey,
                      storePath: binding.storePath ?? storePath,
                      authority: admission.operatorAuthority,
                      log: context.logGateway,
                    });
                  },
                  onTranscriptStartPreparation: () => diagnostics.scope("snapshot")?.finish,
                  abortSignal: activeRunAbort.controller.signal,
                  getProviderLoginConfig: context.getRuntimeConfig,
                  onFollowupQueueDisposition: queuedFollowup.onQueueDisposition,
                  onQueuedFollowupReplyBatch: queuedFollowup.onQueuedFollowupReplyBatch,
                  turnAdoptionLifecycle: queuedFollowup.lifecycle,
                  images: replyOptionImages,
                  imageOrder: imageOrder.length > 0 ? imageOrder : undefined,
                  media: replyOptionMedia?.filter((fact) => !fact.nativeAudio),
                  ...(p.timeoutMs !== undefined ? { timeoutOverrideMs: p.timeoutMs } : {}),
                  thinkingLevelOverride: p.thinking,
                  normalizeThinkingLevelOverride: request.normalizeThinkingLevelOverride,
                  fastModeOverride: p.fastMode,
                  queueModeOverride:
                    admission.operatorAuthority?.participationCeiling || orderedSend
                      ? "followup"
                      : p.queueMode,
                  userTurnTranscriptRecorder: userTurnRecorder,
                  ...injectionDisposition.replyOptions(Boolean(messageInjectionTarget)),
                  fastModeAutoOnSecondsOverride: p.fastAutoOnSeconds,
                  onAgentRunStart,
                  onPreparedAgentRunStart: ({
                    runId,
                    executionIdentityToken,
                    options,
                    transcriptStart,
                  }) => onAgentRunStart(runId, executionIdentityToken, options, transcriptStart),
                  onModelSelected: (modelSelection) => {
                    updateChatRunProvider({
                      runId: clientRunId,
                      resolveGatewayContext: context.resolveGatewayContext,
                      providerId: modelSelection.provider,
                      authProviderId: resolveProviderIdForAuth(modelSelection.provider, {
                        config: cfg,
                      }),
                    });
                    replyDispatch.onModelSelected(modelSelection);
                    emitServerTiming(
                      "model-selected",
                      {
                        provider: modelSelection.provider,
                        model: modelSelection.model,
                      },
                      dispatchStartedAtMs,
                    );
                  },
                },
                admission.sourceRef.input,
              ),
            });
          };
          const dispatchWithRetry = () =>
            withExecRequestTurn(
              {
                identity: {
                  runId: clientRunId,
                  ...getRpcSourceIdentity(admission.sourceRef),
                  ownerConnId: admission.sourceRef.adapter.requester?.connectionId,
                  ownerDeviceId: admission.sourceRef.adapter.requester?.deviceId,
                  initiatingPersonalOperator:
                    admission.sourceRef.adapter.initiatingPersonalOperator,
                  controlUiVisible: admission.sourceRef.adapter.controlUiVisible,
                  turnKind: admission.sourceRef.adapter.turnKind,
                },
                abortSignal: activeRunAbort.controller.signal,
              },
              () =>
                retryDispatch(() =>
                  withDiagnosticsTimelineObserver(diagnostics.observeSpan, () =>
                    withCurrentUserTurnInput(userTurnRecorder, dispatchInbound),
                  ),
                ),
            );
          const runDispatch = async () => {
            using handoff = diagnostics.scope("detail.dispatch.external_handoff");
            return await runChatSendExternalDispatch(params, () => {
              handoff?.finish();
              return dispatchWithRetry();
            });
          };
          const dispatchResult = await runWithAgentWorkspaceReadiness(
            workspacePreparation,
            async () => {
              try {
                return await runDispatch();
              } finally {
                if (workspacePreparation) {
                  using readinessWait = diagnostics.scope("detail.dispatch.workspace_readiness");
                  await workspacePreparation.waitUntilReady();
                  readinessWait?.finish();
                }
              }
            },
          );
          if (dispatchResult.beforeAgentRunBlocked === true) {
            userTurnRecorder.markBlocked();
          }
          return dispatchResult;
        },
        {
          phase: "agent-turn",
          config: cfg,
          attributes: chatSendTraceAttributes,
        },
      ).catch(dispatchErrorLifecycle.captureUnstartedFailure),
    )
    .then(async (dispatchResult) => {
      if (
        (dispatchResult.deferredToActiveRun === "steer" || acceptedMessageInjection) &&
        resolveClientVoiceRunBinding(clientRunId)
      ) {
        const { followSteeredRelayConsult } = await steeredRepliesLoader.load();
        followSteeredRelayConsult(clientRunId);
      }
      diagnostics.finish(dispatchDisposition);
      if (dispatchResult.deferredToActiveRun === "followup" && queuedFollowup.isEnqueued()) {
        const notices = replyDispatch.deliveredReplies
          .map(({ input }) => readChatSendReplyPayload(input))
          .filter(isReplyPayloadStatusNotice);
        if (notices.length > 0) {
          await queuedFollowup.onQueuedFollowupReplyBatch({
            kind: "queued-followup",
            runId: clientRunId,
            originatingChannel: admission.originatingRoute.originatingChannel,
            payloads: notices,
            completion: { kind: "progress" },
          });
        }
      }
      if (acceptedMessageInjection || queuedFollowup.isEnqueued() || queuedFollowup.isTerminal()) {
        return;
      }
      emitServerTiming("dispatch-completed", undefined, dispatchStartedAtMs);
      const postDispatchStartedAtMs = performance.now();
      await measureDiagnosticsTimelineSpan(
        "gateway.chat_send.post_dispatch",
        async () => {
          const replyDispatchResult = replyDispatchRun?.getResult();
          const runtimeOutcome = replyDispatchResult?.terminalOutcome;
          const {
            runtimeClassification,
            runtimeCancelled,
            runtimeFailed,
            returnedAgentErrorPayloads,
            hasOnlyFinalWarnings,
            hasReturnedAgentError,
            returnedAgentErrorMessage,
          } = resolveChatSendReturnedOutcome({
            dispatchResult,
            runtimeOutcome,
            deliveredReplies: replyDispatch.deliveredReplies,
            agentRunStarted,
            isInternalTextSlashCommandTurn,
            collaborativeSteeringRefused: dispatchResult.collaborativeSteeringRefused,
            collaborativeSteeringRefusalNotice:
              injectionDisposition.runState.collaborativeSteeringRefusalNotice,
          });
          if (
            !userTurnRecorder.hasPersisted() &&
            !userTurnRecorder.isBlocked() &&
            (hasReturnedAgentError ||
              (agentRunStarted &&
                returnedAgentErrorPayloads.length === 0 &&
                userTurnRecorder.hasRuntimePersistencePending()))
          ) {
            await persistGatewayUserTurnTranscriptBestEffort();
          }
          const replyFinalization = {
            terminalEntry: admission.sourceRef,
            requesterContext: mediaRequester,
            abortSignal: activeRunAbort.controller.signal,
            accountId,
            context,
            deliveredReplies: replyDispatch.deliveredReplies,
            emitFirstAssistantServerTiming,
            session,
          };
          const owner = injectionDisposition.runState.agentTurnOwner;
          const fallbackCancellation =
            runtimeCancelled &&
            !agentRunStarted &&
            !replyDispatchRun &&
            replyDispatch.deliveredReplies.length === 0;
          if (
            fallbackCancellation &&
            owner &&
            isAgentRunResetAbortReason(owner.abortSignal.reason) &&
            getOperationBackendRunIds(owner)?.has(clientRunId) &&
            isRpcSourceRegistered(activeRunAbort.entry) &&
            !activeRunAbort.entry.adapter.terminalOutcomeObserved &&
            !context.chatRunState.hasAbortMarker(clientRunId)
          ) {
            reserveAgentTerminalEvent({
              runId: clientRunId,
              lifecycleGeneration: getRpcSourceLifecycleGeneration(activeRunAbort.entry),
              sessionKey,
              sessionId: owner.sessionId,
              agentId,
            }).publish({
              phase: "end",
              status: "cancelled",
              aborted: true,
              executionStarted: false,
              stopReason: "aborted",
              endedAt: Date.now(),
            });
          }
          const nativeCancellation =
            fallbackCancellation && activeRunAbort.entry.adapter.terminalOutcomeObserved === true;
          let finalizedSourceReply = false;
          let sideReply: ReplyPayload | undefined;
          if (
            !progressRefresh &&
            (!agentRunStarted || replyDispatchRun || hasOnlyFinalWarnings) &&
            !nativeCancellation &&
            !hasReturnedAgentError &&
            !context.chatRunState.hasAbortMarker(clientRunId)
          ) {
            sideReply = await finalizeChatSendDispatchedReplies({
              ...replyFinalization,
              commandText: isInternalTextSlashCommandTurn ? p.message : undefined,
              requesterConnId: client?.connId,
              foldCommandBlocks: isInternalTextSlashCommandTurn || replyDispatchRun !== undefined,
              persistUserTurnTranscript: persistGatewayUserTurnTranscriptBestEffort,
              suppressReplies: !replyDispatchRun && replyDispatch.hasAppendedWebchatAgentMedia(),
              runtimeOwnsTranscript:
                replyDispatchResult?.assistantTranscript?.agentId === agentId &&
                replyDispatchResult.assistantTranscript.sessionKey === sessionKey &&
                replyDispatchResult.assistantTranscript.sessionId ===
                  getRpcSourceIdentity(activeRunAbort.entry).sessionId,
              state: runtimeCancelled ? "aborted" : "final",
              stopReason: runtimeOutcome?.stopReason,
            });
          } else if (!progressRefresh && !context.chatRunState.hasAbortMarker(clientRunId)) {
            finalizedSourceReply = await finalizeChatSendSourceReplies({
              ...replyFinalization,
              hasReturnedAgentErrorPayloads: hasReturnedAgentError,
              suppressFinal: runtimeFailed,
            });
          }
          const agentFailed =
            dispatchResult.collaborativeSteeringRefused ||
            (hasReturnedAgentError && (runtimeFailed || !finalizedSourceReply));
          await dispatchErrorLifecycle.settleTerminalPersistence();
          const completionError =
            !agentFailed &&
            !runtimeCancelled &&
            !queuedFollowup.isSteered() &&
            params.readCompletionError
              ? await params.readCompletionError()
              : undefined;
          const hasTerminalAgentError = agentFailed || completionError !== undefined;
          const terminalErrorMessage = returnedAgentErrorMessage ?? completionError;
          if (!context.chatRunState.hasAbortMarker(clientRunId)) {
            if (
              hasTerminalAgentError &&
              !dispatchResult.collaborativeSteeringRefused &&
              !(runtimeFailed && activeRunAbort.entry.adapter.suppressErrorNotice === true)
            ) {
              await dispatchErrorLifecycle.recordUnstartedFailure({
                error: terminalErrorMessage ?? "agent returned an error payload",
                notice: terminalErrorMessage,
                ...(dispatchResult.beforeAgentRunBlocked === true && {
                  recordFailureNotice: false,
                }),
              });
              dispatchErrorLifecycle.broadcastError({
                errorMessage: terminalErrorMessage,
                errorKind: runtimeClassification === "timeout" ? "timeout" : undefined,
                stopReason: runtimeOutcome?.stopReason,
              });
            }
            const returnedAgentError = hasTerminalAgentError
              ? errorShape(
                  ErrorCodes.UNAVAILABLE,
                  terminalErrorMessage ?? "agent returned an error payload",
                )
              : undefined;
            setGatewayDedupeEntry({
              dedupe: context.dedupe,
              key: `chat:${clientRunId}`,
              session: captureAgentJobSession({
                ...getRpcSourceIdentity(admission.sourceRef),
                lifecycleGeneration: admission.lifecycleGeneration,
              }),
              entry: {
                ts: Date.now(),
                ok: !hasTerminalAgentError,
                payload: hasTerminalAgentError
                  ? {
                      runId: clientRunId,
                      status: runtimeClassification === "timeout" ? "timeout" : "error",
                      summary: terminalErrorMessage ?? "agent returned an error payload",
                      ...(runtimeOutcome ? { endedAt: runtimeOutcome.endedAt } : {}),
                      ...(runtimeOutcome?.stopReason
                        ? { stopReason: runtimeOutcome.stopReason }
                        : {}),
                    }
                  : runtimeCancelled
                    ? buildAbortedChatSendPayload({
                        runId: clientRunId,
                        endedAt: runtimeOutcome?.endedAt ?? Date.now(),
                        stopReason: runtimeOutcome?.stopReason ?? "aborted",
                      })
                    : {
                        runId: clientRunId,
                        status: progressRefresh && !queuedFollowup.isSteered() ? "completed" : "ok",
                        ...(sideReply ? { result: { payloads: [sideReply] } } : {}),
                        ...(replyDispatchResult?.terminalOutcome?.stopReason
                          ? { stopReason: replyDispatchResult.terminalOutcome.stopReason }
                          : {}),
                      },
                ...(returnedAgentError ? { error: returnedAgentError } : {}),
              },
            });
          }
        },
        {
          phase: "agent-turn",
          config: cfg,
          attributes: chatSendTraceAttributes,
        },
      );
      emitServerTiming(
        "post-dispatch-completed",
        {
          postDispatchMs: roundedChatSendTimingMs(performance.now() - postDispatchStartedAtMs),
        },
        dispatchStartedAtMs,
      );
    })
    .catch((error: unknown) => {
      injection.finishDecision?.();
      diagnostics.finish(dispatchDisposition);
      return dispatchErrorLifecycle.handleError(error);
    });
  trackSessionControllerSourceWork(admission.sourceRef.input, dispatch);
  const completion = (async () => {
    try {
      await dispatch;
    } finally {
      titleTurn.resolve(replyDispatch.deliveredReplies);
      await dispatchErrorLifecycle.finalize();
      emitSessionsChanged(
        context,
        { sessionKey, agentId, reason: "agent.input.settled" },
        { accessChanged: false, rowScope: "runtime" },
      );
      if (userTurnRecorder.isBlocked() && attachments.offloadedRefs.length > 0) {
        void discardPreparedInboundMedia(attachments.offloadedRefs);
      }
    }
  })();
  void completion.catch((error: unknown) => {
    context.logGateway.warn(`webchat dispatch settlement failed: ${formatForLog(error)}`);
  });
  return completion;
}
