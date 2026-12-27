import crypto from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeArrayBackedTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { decideSessionExecutionGrant } from "../../agents/admitted-run-context.js";
import { resolveAgentConfig, resolveAgentRunCwd } from "../../agents/agent-scope-config.js";
import { resolveAgentModelFallbacksOverride } from "../../agents/agent-scope.js";
import {
  runWithCronCreatorAuthorityCapability,
  isFreshChannelCronAuthorityTurn,
} from "../../agents/cron-creator-authority-context.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { bindReplyInputChannel } from "../../agents/harness/host-private-capabilities.js";
import { sessionModelFallbackSelection } from "../../agents/model-selection-config.js";
import { resolveOwnerPromptNumbers } from "../../agents/owner-display.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { revokeRequesterCronAuthority } from "../../agents/subagents/requester-cron-authority.js";
import { copyToolGrant } from "../../agents/tool-policy-shared.js";
import { readChannelContextAdmissionEvidence } from "../../channels/message-access/admission-evidence.js";
import { copyChildSessionPublication } from "../../channels/message-access/child-session-publication.js";
import type { OpenClawConfig } from "../../config/config.js";
import { conversationIdentityFromMsgContext } from "../../config/sessions/conversation-identity-inbound.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { getGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import {
  isMeaningfulMediaFact,
  isMediaKind,
  readPersistedMediaFacts,
  resolveMediaFactKind,
} from "../../media/media-facts.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { readDirectChannelInputProvenance } from "../../sessions/channel-input-origin.js";
import {
  isSessionPersonalBootstrapTurn,
  readSessionInputProfileId,
  resolveTurnPersonalProfiles,
} from "../../sessions/session-participant-input.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import { readUserTurnRequesterOrigin } from "../../sessions/user-turn-transcript-admission.js";
import {
  createUserTurnTranscriptRecorder,
  resolvePersistedUserTurnText,
} from "../../sessions/user-turn-transcript.js";
import { buildChannelUserTurnSender } from "../../sessions/user-turn-transcript.metadata.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { readToolGrant } from "../../shared/tool-grant.js";
import { isInternalMessageChannel, normalizeMessageChannel } from "../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import { bindCommandOwnerAuthority, getCommandOwnerAuthority } from "../command-owner-authority.js";
import { getCommandSenderAuthority } from "../command-sender-authority.js";
import { readChannelCommandSource } from "../command-source.js";
import { shouldHandleTextCommands } from "../commands-text-routing.js";
import { getGroupThreadTurn } from "../group-thread-context.js";
import { getRequesterProfile, transferRequesterProfile } from "../requester-profile.js";
import type { OriginatingChannelType } from "../templating.js";
import { resolveReplyScheduledToolPolicy } from "./agent-runner-run-params.js";
import { resolveCurrentTurnImages } from "./current-turn-images.js";
import { resolveEffectiveReplyRoute } from "./effective-reply-route.js";
import type { PreparedReplyRunAdmission } from "./get-reply-run-admission.js";
import {
  buildPersistedMediaImageLayout,
  resolveProviderFailureAudience,
  suppressUnresolvedPromptMedia,
  updateRoomEventAmbientTranscriptWatermark,
} from "./get-reply-run-helpers.js";
import { prepareQueuedOriginDelivery } from "./get-reply-run-queue.js";
import {
  bindQueuedPersonalCronEditor,
  createReplyCronAuthorityFactory,
  resolveReplyPersonalCronProfileId,
  logReplyCronOwnerWithoutAuthority,
} from "./get-reply-run.cron-requester.js";
import { hasInboundAudio } from "./inbound-media.js";
import { normalizeMessageTimestampMs } from "./message-timestamp.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import {
  canOfferLogs,
  prepareProviderFailurePayload,
  type ProviderNoticeOptions,
} from "./provider-failure-payload.js";
import { bindQueuedGroupHistory, type InternalFollowupRun } from "./queue/types.js";
import { bindQueuedMessageRefresh } from "./queued-message-refresh.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import { recordReplyPreparationFailure } from "./reply-operation-run-state.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { resolveReplySteeringIntent } from "./reply-steering-intent.js";
import { resolveReplyToMode } from "./reply-threading.js";
import { resolveInboundReplyToolAuthorityOverlay } from "./reply-tool-authority-inbound.js";
import { resolveRoutedDeliveryThreadId } from "./routed-delivery-thread.js";
import {
  bindSourceReplyDeliveryRuntime,
  createSourceReplyDeliveryRuntime,
  type SourceReplyDeliveryRuntimeOptions,
} from "./source-reply-delivery-runtime.js";
import {
  buildChannelSourceTurnId,
  readChannelSourceTurnId,
  resolveReplySourceTurnId,
  setChannelSourceTurnId,
  shouldMintChannelSourceTurnId,
} from "./source-turn-id.js";

export async function executePreparedReplyRun(
  state: PreparedReplyRunAdmission,
  readAdmissionConfig: () => OpenClawConfig,
) {
  const {
    context,
    resolvedThinkLevel,
    thinkLevelOverride,
    preparedModelProfile,
    thinkingCatalog,
    skillsSnapshot,
    isRoomEvent,
    providedReplyOperation,
    preparedSessionState,
    resolvedQueue,
    isRunActive,
    runReplyAgent,
    queueKey,
    shouldSteer,
    shouldFollowup,
    hasQueuedFollowups,
    isActive,
    authProfileId,
    authProfileIdSource,
  } = state;
  const {
    prefixedCommandBody,
    queuedBody,
    transcriptBody,
    transcriptCommandBody,
    media: promptMedia,
    inboundMediaIndexes,
    currentInboundContext,
  } = state.promptBodies;
  const {
    params,
    runtimePolicySessionKey,
    traceRunPhase,
    promptSessionCtx,
    inboundEventKind,
    sourceReplyDeliveryMode,
    silentReplyPromptMode,
    useFastReplyRuntime,
    fullAccessState,
    extraSystemPromptParts,
    extraSystemPromptTurnContext,
    sourceConversationContextByMode,
    assessedConversationContextByMode,
    sourceConversationContextPromptOffset,
    extraSystemPromptStatic,
    cliSessionBindingFacts,
    baseBodyTrimmedRaw,
    effectiveResetTriggered,
    isBareSessionReset,
    workspaceDir,
    hasUserBody,
    shouldInjectGroupIntro,
    typingMode,
    terminalReplyExpectation,
    groupParticipation,
  } = context;
  const {
    ctx,
    sessionCtx,
    cfg,
    agentId,
    agentDir,
    command,
    provider,
    model,
    requestedRouteResolution,
    opts,
    timeoutMs,
    resolvedBlockStreamingBreak,
    sessionStore,
    sessionKey,
    storePath,
    resolvedVerboseLevel,
    resolvedReasoningLevel,
    resolvedElevatedLevel,
    execOverrides,
    elevatedEnabled,
    elevatedAllowed,
  } = params;

  const fallbackSelection = sessionModelFallbackSelection(
    preparedSessionState.sessionEntry,
    { provider, model },
    opts?.modelOverride,
  );
  const originatingThreadId = resolveRoutedDeliveryThreadId({ ctx, sessionKey });
  const queuedFollowupAbortSignal =
    opts?.turnAdoptionLifecycle || inboundEventKind === "room_event"
      ? (opts?.queuedFollowupAbortSignal ??
        opts?.turnAdoptionLifecycle?.abortSignal ??
        opts?.abortSignal)
      : undefined;
  const replyRoute = resolveEffectiveReplyRoute({
    ctx: {
      Provider: ctx.Provider ?? sessionCtx.Provider,
      Surface: ctx.Surface ?? sessionCtx.Surface,
      OriginatingChannel: ctx.OriginatingChannel ?? sessionCtx.OriginatingChannel,
      OriginatingTo: ctx.OriginatingTo ?? sessionCtx.OriginatingTo,
      AccountId: ctx.AccountId ?? sessionCtx.AccountId,
      InputProvenance: ctx.InputProvenance ?? sessionCtx.InputProvenance,
      InternalTurnSource: ctx.InternalTurnSource ?? sessionCtx.InternalTurnSource,
      ChatType: ctx.ChatType ?? sessionCtx.ChatType,
    },
    entry: preparedSessionState.sessionEntry,
  });
  const ingressProvider = ctx.Provider ?? ctx.Surface ?? promptSessionCtx.Provider;
  const messageProvider = resolveOriginMessageProvider({
    originatingChannel: replyRoute.channel,
    provider: ingressProvider,
  });
  const inputProvenance = ctx.InputProvenance ?? sessionCtx.InputProvenance;
  const personalProfileId = opts?.scheduledAutomation
    ? undefined
    : resolveReplyPersonalCronProfileId(ctx, opts?.operatorAuthority);
  const noticeChannel = opts?.providerNoticeDeliveryChannel;
  const sourceCanRecoverHere =
    noticeChannel !== undefined &&
    noticeChannel === normalizeMessageChannel(command.surface) &&
    !isInternalMessageChannel(noticeChannel) &&
    ctx.ExplicitDeliverRoute !== true &&
    ctx.InternalTurnSource === undefined &&
    ctx.SenderIsBot !== true &&
    ctx.CommandInterpretationSuppressed !== true &&
    !isRoomEvent &&
    !opts?.scheduledAutomation &&
    (!inputProvenance || inputProvenance.kind === "external_user");
  const canChangeModel =
    sourceCanRecoverHere && preparedSessionState.sessionEntry?.modelSelectionLocked !== true;
  const authority = opts?.operatorAuthority;
  // Channel command permission alone does not establish access to the Control UI.
  const canViewLogs = sourceCanRecoverHere && canOfferLogs(authority, replyRoute.chatType);
  const canOfferFallbackSetting =
    canChangeModel &&
    canViewLogs &&
    authority?.grant.owner === true &&
    !fallbackSelection.hasSessionModelOverride &&
    !opts?.modelOverride &&
    !isSubagentSessionKey(sessionKey) &&
    !preparedSessionState.sessionEntry?.spawnDepth;
  const providerNotice: ProviderNoticeOptions | undefined = noticeChannel
    ? {
        cfg,
        channel: noticeChannel,
        canViewLogs,
        askGatewayOwnerOnAuth:
          !canChangeModel && (replyRoute.chatType === "group" || replyRoute.chatType === "channel")
            ? true
            : undefined,
        allowedRecovery:
          canChangeModel &&
          ctx.CommandAuthorized === true &&
          command.isAuthorizedSender &&
          shouldHandleTextCommands({ cfg, surface: noticeChannel })
            ? ["switch_model"]
            : undefined,
        fallbackSetting: canOfferFallbackSetting
          ? {
              agentId:
                resolveAgentModelFallbacksOverride(cfg, agentId) === undefined
                  ? undefined
                  : agentId,
            }
          : undefined,
      }
    : undefined;
  const freshChannelCronAuthorityTurn = isFreshChannelCronAuthorityTurn({
    messageProvider,
    senderId: sessionCtx.SenderId,
    scheduledAutomation: Boolean(opts?.scheduledAutomation),
    isRoomEvent,
    inputProvenance,
    spawnedBy: personalProfileId ? undefined : preparedSessionState.sessionEntry?.spawnedBy,
    suppressNextUserMessagePersistence: opts?.suppressNextUserMessagePersistence,
  });
  if (freshChannelCronAuthorityTurn && sessionKey) {
    revokeRequesterCronAuthority(sessionKey);
  }
  const currentTurnImages = await traceRunPhase("reply.resolve_current_turn_images", () =>
    resolveCurrentTurnImages({
      ctx,
      cfg,
      images: opts?.images,
      imageOrder: opts?.imageOrder,
      extractedFileImages: opts?.extractedFileImages,
    }),
  );
  const sourceMessageId =
    normalizeOptionalString(sessionCtx.MessageSidFull) ??
    normalizeOptionalString(sessionCtx.MessageSid);
  const sourceTurnId =
    readChannelSourceTurnId(sessionCtx) ??
    (shouldMintChannelSourceTurnId(ctx.Provider ?? ctx.Surface ?? promptSessionCtx.Provider)
      ? buildChannelSourceTurnId({
          provider: messageProvider,
          accountId: replyRoute.accountId,
          conversationId: replyRoute.to,
          messageId: sourceMessageId,
        })
      : undefined);
  setChannelSourceTurnId(sessionCtx, sourceTurnId);
  const persistChannelSender =
    replyRoute.chatType === "group" ||
    replyRoute.chatType === "channel" ||
    (replyRoute.chatType === "direct" &&
      ctx.InboundAccessAuthorized === true &&
      ctx.SenderIsSelf !== true);
  const ctxMediaForPersistence = ctx.media ?? [];
  const unresolvedSourceIndexes = new Set(currentTurnImages.unresolvedSourceIndexes ?? []);
  const userTurnMediaForPersistence = [...ctxMediaForPersistence, ...(opts?.media ?? [])];
  const promptMediaForRun = suppressUnresolvedPromptMedia({
    promptMedia: promptMedia ?? [],
    inboundMediaIndexes,
    unresolvedSourceIndexes,
  });
  const mediaImageLayout = buildPersistedMediaImageLayout({
    ctx,
    media: userTurnMediaForPersistence,
    ctxMediaCount: ctxMediaForPersistence.length,
    imageOrder: currentTurnImages.imageOrder,
    imageSourceIndexes: currentTurnImages.imageSourceIndexes,
  });
  const promptMediaSourceIndexes = currentTurnImages.imageSourceIndexes?.map((sourceIndex) => {
    const promptIndex = sourceIndex === undefined ? -1 : inboundMediaIndexes.indexOf(sourceIndex);
    return promptIndex >= 0 ? promptIndex : undefined;
  });
  const promptMediaImageLayout = buildPersistedMediaImageLayout({
    ctx: {},
    media: promptMediaForRun,
    ctxMediaCount: inboundMediaIndexes.length,
    imageOrder: currentTurnImages.imageOrder,
    imageSourceIndexes: promptMediaSourceIndexes,
  });
  const userTurnTimestamp = normalizeMessageTimestampMs(ctx.Timestamp);
  const userTurnTranscriptText =
    !hasUserBody && transcriptBody === MEDIA_ONLY_USER_TEXT
      ? ""
      : resolvePersistedUserTurnText(transcriptBody);
  const conversationIdentity = conversationIdentityFromMsgContext({ ctx: sessionCtx });
  const conversationRef = conversationIdentity?.conversationRef;
  const transportReplyToId =
    normalizeOptionalString(sessionCtx.ReplyToIdFull) ??
    normalizeOptionalString(sessionCtx.ReplyToId);
  const transportThreadId =
    sessionCtx.MessageThreadId === undefined
      ? undefined
      : normalizeOptionalString(String(sessionCtx.MessageThreadId));
  const transportChannel =
    normalizeOptionalString(conversationIdentity?.channel) ??
    normalizeOptionalString(sessionCtx.OriginatingChannel) ??
    normalizeOptionalString(sessionCtx.Provider);
  const inputIdempotencyKey =
    sourceTurnId ?? (opts?.internalEventExecution ? sourceMessageId : undefined);
  const transportMessageId = opts?.internalEventExecution ? inputIdempotencyKey : sourceMessageId;
  const senderTimeZone =
    !opts?.internalEventExecution &&
    !ctx.SenderIsBot &&
    (!inputProvenance || inputProvenance.kind === "external_user")
      ? resolveReportedTimeZone(ctx.SenderTimeZone)
      : undefined;
  const transport = {
    ...(senderTimeZone ? { senderTimeZone } : {}),
    ...(transportChannel ? { channel: transportChannel } : {}),
    ...(conversationRef ? { conversationRef } : {}),
    ...(transportMessageId ? { messageId: transportMessageId } : {}),
    ...(!opts?.internalEventExecution && sessionCtx.MessageSids && sessionCtx.MessageSids.length > 1
      ? { messageIds: sessionCtx.MessageSids }
      : {}),
    ...(transportReplyToId ? { replyToId: transportReplyToId } : {}),
    ...(transportThreadId ? { threadId: transportThreadId } : {}),
  };
  const requesterOrigin =
    readUserTurnRequesterOrigin(opts?.userTurnTranscriptRecorder) ??
    captureRequesterOrigin({
      ...resolveInboundReplyToolAuthorityOverlay({
        ctx: sessionCtx,
        sessionEntry: preparedSessionState.sessionEntry,
        senderIsOwner: command.senderIsOwner,
        operatorAuthority: opts?.operatorAuthority,
        disableTools: false,
      }),
      sessionKey,
      operatorProfileId: opts?.operatorAuthority?.profileId,
      delegatedCreatorProfileId: getRequesterProfile(ctx)?.id,
    });
  const userTurnInput =
    userTurnTranscriptText !== undefined || userTurnMediaForPersistence.length > 0
      ? {
          text: userTurnTranscriptText,
          externalReply: sessionCtx.ExternalReply,
          senderIsOwner: command.senderIsOwner,
          requesterOrigin,
          ...(inputIdempotencyKey ? { idempotencyKey: inputIdempotencyKey } : {}),
          provenance: inputProvenance ?? readDirectChannelInputProvenance(ctx),
          ...(Object.keys(transport).length > 0 ? { transport } : {}),
          ...(userTurnMediaForPersistence.length > 0 ? { media: userTurnMediaForPersistence } : {}),
          ...(mediaImageLayout ? { mediaImageLayout } : {}),
          ...(userTurnTimestamp ? { timestamp: userTurnTimestamp } : {}),
          sender: persistChannelSender ? buildChannelUserTurnSender(sessionCtx) : undefined,
        }
      : undefined;
  const approvedInputLifecycleRevision = preparedSessionState.sessionEntry?.lifecycleRevision;
  const userTurnTranscriptRecorder =
    opts?.userTurnTranscriptRecorder ??
    (userTurnInput
      ? createUserTurnTranscriptRecorder({
          input: userTurnInput,
          inputAlreadyAccepted: true,
          trackInputCompletion: opts?.internalEventExecution ? true : undefined,
          reclaimCancelledSourceTurn:
            sourceTurnId && !opts?.internalEventExecution ? true : undefined,
          target: () => ({
            sessionId: preparedSessionState.sessionId,
            sessionKey: sessionKey ?? preparedSessionState.sessionId,
            sessionEntry: preparedSessionState.sessionEntry,
            ...(sessionStore ? { sessionStore } : {}),
            ...(storePath ? { storePath } : {}),
            agentId,
            cwd: workspaceDir,
            config: cfg,
          }),
          errorContext: "reply user turn transcript",
          beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
          onApprovedMessagePersisted:
            opts?.onApprovedChannelInput && !isRoomEvent && sessionKey
              ? (message) => {
                  if (
                    message["__openclaw"]?.beforeAgentRunBlocked !== undefined ||
                    message.display === false ||
                    message.excludeFromContext === true ||
                    (message.provenance && message.provenance.kind !== "external_user")
                  ) {
                    return;
                  }
                  const approvedText = extractTextFromChatContent(message.content, {
                    joinWith: "\n",
                    normalizeText: (value) => value,
                  });
                  const committedText = approvedText?.trim();
                  let text = committedText;
                  if (!text && opts.formatApprovedChannelMedia) {
                    const media = (readPersistedMediaFacts(message) ?? [])
                      .filter((fact) => fact.source !== "quote" && isMeaningfulMediaFact(fact))
                      .map((fact) => {
                        // Persisted kinds need runtime validation. Only pass the bounded
                        // category to the channel, even if inference used a private path.
                        const kind = resolveMediaFactKind(fact);
                        return { kind: isMediaKind(kind) ? kind : undefined };
                      });
                    if (media.length > 0) {
                      text = opts.formatApprovedChannelMedia(media);
                    }
                  }
                  if (text) {
                    opts.onApprovedChannelInput?.({
                      sessionKey,
                      sessionId: preparedSessionState.sessionId,
                      lifecycleRevision: approvedInputLifecycleRevision,
                      text,
                      sourceTextUnchanged:
                        Boolean(committedText) && approvedText === userTurnTranscriptText,
                    });
                  }
                }
              : undefined,
          onMessagePersisted: isRoomEvent
            ? async () =>
                await updateRoomEventAmbientTranscriptWatermark({
                  expectedSessionId: preparedSessionState.sessionId,
                  sessionCtx,
                  storePath,
                  sessionKey: sessionKey ?? preparedSessionState.sessionId,
                })
            : undefined,
        })
      : undefined);
  if (userTurnTranscriptRecorder) {
    await opts?.internalEventExecution?.prepareInput?.(
      userTurnTranscriptRecorder,
      readReplySourceInput(opts)?.abortSignal,
    );
  }
  if (params.workspaceRestoreError) {
    await userTurnTranscriptRecorder?.persistApproved();
    params.typing.cleanup();
    recordReplyPreparationFailure(opts, params.workspaceRestoreError);
    return { text: params.workspaceRestoreError.message, isError: true };
  }
  const replyPolicyChannel =
    (replyRoute.channel as OriginatingChannelType | undefined) ??
    (messageProvider as OriginatingChannelType | undefined);
  const queuedToolsAllow = copyToolGrant(readToolGrant(opts));
  const admittedSessionSettings =
    opts?.admittedSessionSettings ?? preparedSessionState.sessionEntry;
  const groupTurn = getGroupThreadTurn();
  const personalBootstrapEligible = isSessionPersonalBootstrapTurn({
    ...ctx,
    SessionKey: sessionKey,
    InternalTurnSource: ctx.InternalTurnSource ?? sessionCtx.InternalTurnSource,
    InputProvenance: inputProvenance,
  });
  const channelOwnerAuthority = getCommandOwnerAuthority(ctx);
  const { senderIsOwner } = command;
  const authorityRunId =
    freshChannelCronAuthorityTurn && (command.senderIsOwner || personalProfileId)
      ? (opts?.runId ?? crypto.randomUUID())
      : undefined;
  const inheritedCronCreatorAuthorityCapability = opts?.cronCreatorAuthorityCapability;
  const createChannelCronAuthority =
    !inheritedCronCreatorAuthorityCapability && freshChannelCronAuthorityTurn && messageProvider
      ? createReplyCronAuthorityFactory(sessionCtx, {
          personalProfileId,
          creationSession: preparedSessionState.sessionEntry,
          channel: messageProvider,
          senderId: sessionCtx.SenderId,
          accountId: ctx.AccountId ?? sessionCtx.AccountId,
        })
      : undefined;
  if (authorityRunId && !inheritedCronCreatorAuthorityCapability && !createChannelCronAuthority) {
    logReplyCronOwnerWithoutAuthority(sessionCtx, {
      channel: messageProvider,
      accountId: ctx.AccountId ?? sessionCtx.AccountId,
    });
  }
  const replyThreading = isBareSessionReset
    ? { ...sessionCtx.ReplyThreading, implicitCurrentMessage: "deny" as const }
    : sessionCtx.ReplyThreading;
  const groupRoundMessageId = groupTurn && groupTurn.round > 1 ? groupTurn.messageId : undefined;
  const followupRun = {
    disableCollectBatching: Boolean(opts?.operatorAuthority?.participationCeiling),
    createChannelCronAuthority,
    createPersonalCronEditor: bindQueuedPersonalCronEditor(
      !isRoomEvent &&
        !inputProvenance &&
        !opts?.scheduledAutomation &&
        !opts?.suppressNextUserMessagePersistence
        ? (inheritedCronCreatorAuthorityCapability?.personalProfileId ?? personalProfileId)
        : undefined,
    ),
    groupParticipation:
      groupParticipation && !hasInboundAudio(sessionCtx)
        ? { ...groupParticipation, promptComponentByMode: assessedConversationContextByMode }
        : undefined,
    prompt: queuedBody,
    voiceTranscript:
      sourceTurnId &&
      !opts?.userTurnTranscriptRecorder &&
      !opts?.internalEventExecution &&
      ctx.SourceModality === "voice" &&
      !readChannelCommandSource(sessionCtx)?.text.trim() &&
      replyRoute.chatType === "direct" &&
      !ctx.rawText?.trim() &&
      !ctx.RawBody?.trim() &&
      !ctx.CommandBody?.trim() &&
      ctx.Transcript &&
      userTurnMediaForPersistence.length === 1 &&
      userTurnMediaForPersistence[0]?.source !== "quote" &&
      queuedBody === prefixedCommandBody &&
      transcriptBody === transcriptCommandBody
        ? ctx.Transcript
        : undefined,
    readAdmissionConfig,
    sourceTurnId: resolveReplySourceTurnId({
      sourceTurnId,
      admissionRunId: sourceMessageId,
      ingressProvider,
    }),
    personalBootstrapEligible,
    providerFailureAudience: resolveProviderFailureAudience(command, messageProvider),
    operatorAuthority: opts?.operatorAuthority,
    sessionPrincipalTurn: opts?.sessionPrincipalTurn,
    transcriptPrompt: transcriptCommandBody,
    ...(userTurnTranscriptRecorder ? { userTurnTranscriptRecorder } : {}),
    currentInboundEventKind: inboundEventKind,
    currentInboundAudio: hasInboundAudio(sessionCtx),
    gatewayLocalUserIngress: getGatewayLocalUserIngress(ctx),
    channelAdmissionEvidence:
      readChannelContextAdmissionEvidence(ctx) ?? readChannelContextAdmissionEvidence(sessionCtx),
    currentInboundContext,
    explicitSkillSelections: params.explicitSkillSelections,
    ...(queuedFollowupAbortSignal ? { abortSignal: queuedFollowupAbortSignal } : {}),
    ...prepareQueuedOriginDelivery(opts),
    [replyCallbackCustody]: opts?.[replyCallbackCustody],
    turnAdoptionLifecycle: opts?.turnAdoptionLifecycle,
    runObservers: {
      awaitSessionDiffBaseline: opts?.awaitSessionDiffBaseline,
      onAgentRunStart: opts?.onAgentRunStart,
      onPreparedAgentRunStart: opts?.onPreparedAgentRunStart,
      onAgentRunTerminalOutcome: opts?.onAgentRunTerminalOutcome,
      onModelSelected: opts?.onModelSelected,
      prepareAssistantTranscriptMessage: opts?.prepareAssistantTranscriptMessage,
      resolveReplyDelivery: opts?.resolveReplyDelivery,
      resolveReplyDeliveryFacts: opts?.resolveReplyDeliveryFacts,
      onDeliberateSilentTerminalReply: opts?.onDeliberateSilentTerminalReply,
    },
    ...(opts?.onFollowupQueueDisposition
      ? { onQueueDisposition: opts.onFollowupQueueDisposition }
      : {}),
    messageId: groupRoundMessageId ?? sessionCtx.MessageSidFull ?? sessionCtx.MessageSid,
    messageIdChannel: groupRoundMessageId ? null : (ingressProvider ?? null),
    summaryLine: baseBodyTrimmedRaw,
    ...(queuedToolsAllow !== undefined ? { toolsAllow: queuedToolsAllow } : {}),
    ...(opts?.disableTools !== undefined ? { disableTools: opts.disableTools } : {}),
    enqueuedAt: Date.now(),
    currentTurnImagesPrepared: true as const,
    images: currentTurnImages.images,
    imageOrder: currentTurnImages.imageOrder,
    mediaImageLayout: promptMediaImageLayout,
    media: promptMediaForRun,
    originatingChannel: replyRoute.channel,
    originatingTo: replyRoute.to,
    originatingDeliveryTo: ctx.ReplyDeliveryTo,
    originatingAccountId: replyRoute.accountId,
    originatingThreadId: replyRoute.threadId ?? originatingThreadId,
    originatingReplyToId: promptSessionCtx.ReplyToId,
    originatingReplyThreading: replyThreading,
    originatingReplyToMode:
      promptSessionCtx.ReplyToMode ??
      resolveReplyToMode(cfg, replyPolicyChannel, replyRoute.accountId, replyRoute.chatType),
    originatingChatId:
      normalizeOptionalString(sessionCtx.NativeChannelId) ??
      normalizeOptionalString(sessionCtx.ChatId),
    originatingChatType: replyRoute.chatType,
    run: {
      scheduledAutomation: opts?.scheduledAutomation,
      scheduledToolPolicy: resolveReplyScheduledToolPolicy({
        scheduledAutomation: opts?.scheduledAutomation,
      }),
      onOperationAdmitted: opts?.onReplyOperationAdmitted,
      internalEventExecution: opts?.internalEventExecution,
      providerReviewAcknowledgment: opts?.providerReviewAcknowledgment,
      agentId,
      agentDir,
      sessionId: preparedSessionState.sessionId,
      sessionKey,
      runtimePolicySessionKey,
      messageProvider,
      mediaNormalizationOwner: opts?.mediaNormalizationOwner,
      clientCaps: ctx.GatewayClientCaps,
      ...resolveTurnPersonalProfiles(
        sessionKey,
        preparedSessionState.sessionEntry,
        personalBootstrapEligible,
      ),
      gatewayUiCommandTarget: ctx.GatewayUiCommandTarget,
      toolBindings: ctx.GatewayRunToolBindings,
      chatType: replyRoute.chatType,
      agentAccountId: replyRoute.accountId,
      conversationRoutePeerId: sessionCtx.ConversationRoutePeerId,
      requesterOrigin,
      conversationToolPolicy: sessionCtx.ConversationToolPolicy,
      conversationId: sessionCtx.ChatId,
      messageThreadId: sessionCtx.MessageThreadId,
      operatorProfileId: opts?.operatorAuthority?.profileId,
      groupId: resolveGroupSessionKey(sessionCtx)?.id,
      groupChannel:
        normalizeOptionalString(sessionCtx.GroupChannel) ??
        normalizeOptionalString(sessionCtx.GroupSubject),
      groupSpace: normalizeOptionalString(sessionCtx.GroupSpace),
      memberRoleIds: normalizeArrayBackedTrimmedStringList(sessionCtx.MemberRoleIds),
      spawnedBy: normalizeOptionalString(preparedSessionState.sessionEntry?.spawnedBy),
      senderId: normalizeOptionalString(sessionCtx.SenderId),
      channelContext: ctx.ChannelContext ?? sessionCtx.ChannelContext,
      senderName: normalizeOptionalString(sessionCtx.SenderName),
      senderUsername: normalizeOptionalString(sessionCtx.SenderUsername),
      senderE164: normalizeOptionalString(sessionCtx.SenderE164),
      senderIsOwner,
      gitContributorProfileId: getRequesterProfile(ctx)?.id ?? readSessionInputProfileId(ctx),
      mcpRequesterProfileId:
        !ctx.InternalTurnSource && (!inputProvenance || inputProvenance.kind === "external_user")
          ? getCommandSenderAuthority(ctx)?.()
          : undefined,
      traceAuthorized: senderIsOwner || (ctx.GatewayClientScopes ?? []).includes("operator.admin"),
      traceLevelOverride: params.directives.traceLevel,
      verboseLevelOverride: params.directives.verboseLevel,
      approvalReviewerDeviceId: opts?.operatorAuthority?.participationCeiling
        ? undefined
        : normalizeOptionalString(ctx.ApprovalReviewerDeviceId),
      sessionFile: preparedSessionState.sessionFile,
      workspaceDir,
      cwd:
        normalizeOptionalString(preparedSessionState.sessionEntry?.spawnedCwd) ??
        resolveAgentRunCwd(cfg, agentId),
      ...decideSessionExecutionGrant({
        permissionMode: admittedSessionSettings?.permissionMode,
        sessionRoot: normalizeOptionalString(preparedSessionState.sessionEntry?.sessionRoot),
        operatorAuthority: opts?.operatorAuthority,
        senderPermissionMode: opts?.senderPermissionMode,
      }),
      blindPrompt: preparedSessionState.sessionEntry?.blindPrompt,
      config: cfg,
      toolOverrides: admittedSessionSettings?.toolOverrides,
      skillsSnapshot,
      provider,
      model,
      requestedRouteResolution,
      modelSelectionLocked: preparedSessionState.sessionEntry?.modelSelectionLocked === true,
      ...fallbackSelection,
      autoFallbackPrimaryProbe: params.autoFallbackPrimaryProbe,
      authProfileId,
      authProfileIdSource,
      thinkingCatalog,
      preparedModelProfile,
      thinkLevel: resolvedThinkLevel,
      thinkingExplicit: params.thinkingExplicit,
      cyberAccessProgram:
        opts?.scheduledAutomation?.job.cyberAccessProgram ??
        preparedSessionState.sessionEntry?.cyberAccessProgram,
      thinkLevelOverride,
      ...(() => {
        if (useFastReplyRuntime) {
          return { fastMode: false, fastModeAutoOnSeconds: undefined, fastModeOverride: true };
        }
        const fastModeState = resolveFastModeState({
          cfg,
          provider,
          model,
          agentId,
          sessionEntry: preparedSessionState.sessionEntry,
          sessionModel: resolveSessionSpeedModelRef(
            cfg,
            preparedSessionState.sessionEntry,
            agentId,
          ),
        });
        return {
          fastMode: params.resolvedFastModeOverride
            ? params.resolvedFastMode
            : fastModeState.requestMode,
          fastModeAutoOnSeconds:
            params.resolvedFastModeAutoOnSeconds ?? fastModeState.fastAutoOnSeconds,
          ...(params.resolvedFastModeOverride ? { fastModeOverride: true } : {}),
          ...(params.resolvedFastModeAutoOnSecondsOverride
            ? { fastModeAutoOnSecondsOverride: true }
            : {}),
        };
      })(),
      verboseLevel: resolvedVerboseLevel,
      reasoningLevel: resolvedReasoningLevel,
      elevatedLevel: resolvedElevatedLevel,
      execOverrides,
      bashElevated: {
        enabled: elevatedEnabled,
        allowed: elevatedAllowed,
        defaultLevel: resolvedElevatedLevel ?? "off",
        fullAccessAvailable: fullAccessState.available,
        ...(fullAccessState.blockedReason
          ? { fullAccessBlockedReason: fullAccessState.blockedReason }
          : {}),
      },
      timeoutMs,
      runTimeoutOverrideMs:
        opts?.timeoutOverrideMs !== undefined || opts?.timeoutOverrideSeconds !== undefined
          ? timeoutMs
          : undefined,
      blockReplyBreak: resolvedBlockStreamingBreak,
      ownerNumbers: resolveOwnerPromptNumbers({
        ownerNumbers: command.ownerList,
        senderId: command.senderId,
        senderIsOwner: command.senderIsOwner,
      }),
      inputProvenance,
      ...(opts?.suppressNextUserMessagePersistence
        ? { suppressNextUserMessagePersistence: true }
        : {}),
      extraSystemPrompt: extraSystemPromptParts.join("\n\n") || undefined,
      extraSystemPromptTurnContext,
      sourceReplyDeliveryMode,
      bootstrapContextMode: opts?.bootstrapContextMode,
      taskSuggestionDeliveryMode: opts?.taskSuggestionDeliveryMode,
      silentReplyPromptMode,
      extraSystemPromptStatic,
      cliSessionBindingFacts,
      skipProviderRuntimeHints: useFastReplyRuntime,
      terminalReplyExpectation,
      suppressTranscriptOnlyAssistantPersistence: isRoomEvent,
      ...(opts?.skillLibraryAuthoring ? { skillLibraryAuthoring: opts.skillLibraryAuthoring } : {}),
      ...(!useFastReplyRuntime &&
      isReasoningTagProvider(provider, { config: cfg, workspaceDir, modelId: model })
        ? { enforceFinalTag: true }
        : {}),
    },
  };
  if (opts?.turnAdoptionLifecycle?.queuedMessage) {
    bindQueuedMessageRefresh(followupRun, ctx);
  }
  const { readEditedBodies } = state.promptBodies;
  if (userTurnTranscriptRecorder?.replaceTextBeforePersistence && readEditedBodies) {
    const recorder = userTurnTranscriptRecorder;
    const queued: InternalFollowupRun = followupRun;
    queued.refreshQueuedMessage = async (prompt) => {
      if (prompt !== queuedBody || recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
        return undefined;
      }
      const edit = await readEditedBodies();
      if (!edit) {
        return undefined;
      }
      recorder.replaceTextBeforePersistence?.(edit.text);
      const message = await recorder.resolveMessage();
      return message?.content === edit.text
        ? { prompt: edit.prompt, transcriptPrompt: edit.transcriptPrompt, message }
        : undefined;
    };
  }
  if (!groupTurn || groupTurn.round === 1) {
    bindQueuedGroupHistory(followupRun, state.promptBodies.pendingGroupHistory);
  }
  const sourceReplyDeliveryRuntimeOptions = opts as SourceReplyDeliveryRuntimeOptions | undefined;
  if (!inputProvenance || inputProvenance.kind === "external_user") {
    transferRequesterProfile(ctx, followupRun, followupRun.run);
    bindReplyInputChannel(
      followupRun.run,
      ctx.SenderIsBot ? undefined : (ctx.Provider ?? ctx.Surface),
    );
  }
  copyChildSessionPublication(sessionCtx, followupRun.run);
  if (channelOwnerAuthority) {
    bindCommandOwnerAuthority(followupRun.run, channelOwnerAuthority);
  }
  if (sourceReplyDeliveryRuntimeOptions?.sourceReplyDeliveryModeOrigin || groupParticipation) {
    const sourceReplyDeliveryRuntime = createSourceReplyDeliveryRuntime({
      origin: sourceReplyDeliveryRuntimeOptions?.sourceReplyDeliveryModeOrigin ?? "stable_policy",
      initialMode: sourceReplyDeliveryMode ?? "automatic",
      projections: [followupRun.run, ...(opts ? [opts] : [])],
      promptComponentByMode: sourceConversationContextByMode,
      promptComponentOffset: sourceConversationContextPromptOffset,
      onModeResolved: sourceReplyDeliveryRuntimeOptions?.onSourceReplyDeliveryModeResolved,
    });
    bindSourceReplyDeliveryRuntime(followupRun.run, sourceReplyDeliveryRuntime);
  }
  const createdCronCreatorAuthorityCapability = authorityRunId
    ? createChannelCronAuthority?.(authorityRunId)
    : undefined;
  const cronCreatorAuthorityCapability =
    inheritedCronCreatorAuthorityCapability ?? createdCronCreatorAuthorityCapability;
  const execute = async () => {
    const result = await runReplyAgent({
      ...params,
      steeringIntent: resolveReplySteeringIntent({
        directives: params.directives,
        resetTriggered: effectiveResetTriggered,
      }),
      commandBody: prefixedCommandBody,
      transcriptCommandBody,
      followupRun,
      queueKey,
      resolvedQueue: opts?.operatorAuthority?.participationCeiling
        ? { ...resolvedQueue, mode: "followup" }
        : resolvedQueue,
      shouldSteer: opts?.operatorAuthority?.participationCeiling ? false : shouldSteer,
      shouldFollowup: opts?.operatorAuthority?.participationCeiling ? true : shouldFollowup,
      hasQueuedFollowups,
      isActive,
      isRunActive,
      opts:
        authorityRunId || cronCreatorAuthorityCapability || providerNotice
          ? {
              ...opts,
              ...(authorityRunId ? { runId: authorityRunId } : {}),
              ...(cronCreatorAuthorityCapability ? { cronCreatorAuthorityCapability } : {}),
              ...(providerNotice ? { providerNotice } : {}),
            }
          : opts,
      sessionEntry: preparedSessionState.sessionEntry,
      runtimePolicySessionKey,
      resolvedVerboseLevel: resolvedVerboseLevel ?? "off",
      toolProgressDetail: resolveAgentConfig(cfg, agentId)?.toolProgressDetail,
      isNewSession: params.isNewSession,
      shouldInjectGroupIntro,
      typingMode,
      resetTriggered: effectiveResetTriggered,
      replyThreadingOverride: replyThreading,
      replyOperation: providedReplyOperation,
    });
    // A thrown terminal failure can bypass the runner's final payload builder.
    if (!providerNotice || !result) {
      return result;
    }
    return Array.isArray(result)
      ? result.map((payload) => prepareProviderFailurePayload(payload, providerNotice))
      : prepareProviderFailurePayload(result, providerNotice);
  };
  return createdCronCreatorAuthorityCapability
    ? runWithCronCreatorAuthorityCapability(
        createdCronCreatorAuthorityCapability,
        execute,
        opts?.abortSignal,
      )
    : execute();
}
