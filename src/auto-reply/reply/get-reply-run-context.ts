import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  formatAudioTranscriptForDisplay,
  formatAudioTranscripts,
  formatMediaUnderstandingBody,
} from "../../../packages/media-understanding-common/src/format.js";
import {
  buildAgentMentionInstruction,
  isSessionsSendAvailableForRun,
} from "../../agents/agent-mention-instructions.js";
import { resolveAgentConfig } from "../../agents/agent-scope.js";
import type { CurrentInboundPromptContext } from "../../agents/embedded-agent-runner/run/params.js";
import { appendCurrentInboundContext } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { resolveEmbeddedFullAccessState } from "../../agents/embedded-agent-runner/sandbox-info.js";
import { resolveRequestGitCoauthorPrompt } from "../../agents/git-coauthor-prompt.js";
import { resolveAgentIdentity } from "../../agents/identity.js";
import type { RuntimeContextFragment } from "../../agents/internal-runtime-context.js";
import { buildPrAttributionPrompt, preparePrAttribution } from "../../agents/pr-attribution.js";
import {
  isSyntheticSourceReplyTurn,
  resolveReplyCompletion,
} from "../../agents/reply-completion.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import type { SilentReplyPromptMode } from "../../agents/system-prompt.types.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { copyChannelParticipantAdmissionEvidence } from "../../channels/message-access/admission-evidence.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { matchesExecRequestTurn } from "../../infra/exec-request-context.js";
import {
  normalizeMediaFacts,
  resolveMediaFactKind,
  type MediaFact,
} from "../../media/media-facts.js";
import { MESSAGE_TOOL_ONLY_DELIVERY_HINT } from "../../plugin-sdk/message-tool-delivery-hints.js";
import {
  isAcpSessionKey,
  isSubagentSessionKey,
  normalizeMainKey,
} from "../../routing/session-key.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import { updateSessionControllerSourcePolicy } from "../../sessions/session-controller.mailbox.js";
import { readSessionInputProfileId } from "../../sessions/session-participant-input.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import { hasControlCommand } from "../command-detection.js";
import { readChannelCommandSource } from "../command-source.js";
import {
  isExplicitFollowupCommandTurn,
  isNativeCommandTurn,
  isTextSlashCommandTurn,
  resolveCommandTurnContext,
} from "../command-turn-context.js";
import { isExplicitCommandTurnContext } from "../command-turn-detection.js";
import { resolveEnvelopeFormatOptions } from "../envelope.js";
import { buildInboundMediaNoteProjection } from "../media-note.js";
import { getRequesterProfile } from "../requester-profile.js";
import { normalizeThinkLevel } from "../thinking.js";
import { applySessionHints } from "./body.js";
import { appendChannelPromptContext } from "./channel-prompt-context.js";
import { shouldUseReplyFastTestRuntime } from "./get-reply-fast-path.js";
import {
  buildExecOverridePromptHint,
  finishReplyPreparation,
  formatRoomEventLine,
  hasInboundHistoryBody,
  hasReplyTargetContext,
} from "./get-reply-run-helpers.js";
import type { RunPreparedReplyParams } from "./get-reply-run.types.js";
import {
  buildInboundDeliveryGuidance,
  buildSourceConversationContexts,
  defaultGroupActivation,
  resolveGroupRequireMention,
} from "./groups.js";
import { CURRENT_MESSAGE_MARKER } from "./history.js";
import { markInboundContextLabel } from "./inbound-context-marker.js";
import { hasInboundMedia } from "./inbound-media.js";
import { projectTelegramCurrentMessageCarrier } from "./inbound-meta.current-message.js";
import {
  buildInboundMetaSystemPrompt,
  buildInboundUserContext,
  formatActiveGoalContext,
  OPTIONAL_CURRENT_MESSAGE_MARKER,
  resolveInboundUserContextPromptJoiner,
} from "./inbound-meta.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import { prepareReplyConversation } from "./prompt-session-context.js";
import { resolveQueueSettings } from "./queue/settings-runtime.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import {
  resolveBareResetBootstrapFileAccess,
  resolveBareSessionResetPromptState,
} from "./session-reset-prompt.js";
import { resolveSessionStableReplyMode } from "./session-stable-reply-mode.js";
import {
  isInternalSourceReplyChannel,
  resolveSourceReplyExpectation,
} from "./source-reply-delivery-mode.js";
import { shouldApplyStartupContext, buildSessionStartupContextPrelude } from "./startup-context.js";
import { resolveTypingMode } from "./typing-mode.js";
import { resolveRunTypingPolicy } from "./typing-policy.js";

const ROOM_EVENT_PROMPT = "[OpenClaw room event]";

function withThreadContextSlot(
  context: CurrentInboundPromptContext | undefined,
  threadContextSlot: CurrentInboundPromptContext["threadContextSlot"],
): CurrentInboundPromptContext | undefined {
  return context && threadContextSlot ? { ...context, threadContextSlot } : context;
}
const RESUMABLE_ROOM_CONTEXT_OMITTED_PREFIXES = [
  "Conversation context (chronological, selected for current message):",
  "Chat history since last reply:",
  "Recent chat history:",
];

export async function prepareReplyRunContext(params: RunPreparedReplyParams) {
  const {
    ctx,
    sessionCtx,
    conversation,
    cfg,
    agentId,
    agentCfg,
    sessionCfg,
    commandAuthorized,
    command,
    allowTextCommands,
    defaultActivation,
    elevatedEnabled,
    elevatedAllowed,
    provider,
    model,
    perMessageQueueMode,
    typing,
    opts,
    isNewSession,
    resetTriggered,
    systemSent,
    sessionKey,
    runtimePolicySessionKey,
    workspaceDir: configuredWorkspaceDir,
    sessionEntryHandle,
    sessionStore,
  } = params;
  const { resolvedElevatedLevel, execOverrides, abortedLastRun, sessionEntry } = params;
  const isInternalEvent = opts?.internalEventExecution !== undefined;
  const explicitThinkingLevelOverride = normalizeThinkLevel(opts?.thinkingLevelOverride);
  const effectiveQueueMode = opts?.queueModeOverride ?? perMessageQueueMode;
  const traceAttributes = {
    provider,
    hasSessionKey: Boolean(sessionKey),
    queueMode: effectiveQueueMode ?? "configured",
  };
  const traceRunPhase = <T>(name: string, run: () => Promise<T> | T): Promise<T> =>
    measureDiagnosticsTimelineSpan(name, run, {
      phase: "agent-turn",
      config: cfg,
      attributes: traceAttributes,
    });
  const promptSessionCtx = { ...sessionCtx, ...conversation.fields };
  copyChannelParticipantAdmissionEvidence(ctx, promptSessionCtx);
  if (sessionCtx !== ctx) {
    copyChannelParticipantAdmissionEvidence(sessionCtx, promptSessionCtx);
  }
  const inboundEventKind = promptSessionCtx.InboundEventKind;
  const isInternalPromptChannel = isInternalSourceReplyChannel(promptSessionCtx);
  const sourceReplyDeliveryMode =
    inboundEventKind === "room_event" && !isInternalPromptChannel
      ? "message_tool_only"
      : isInternalPromptChannel && opts?.sourceReplyDeliveryMode === undefined
        ? "automatic"
        : opts?.sourceReplyDeliveryMode;
  const isSyntheticTurn = isSyntheticSourceReplyTurn({
    inputProvenance: promptSessionCtx.InputProvenance,
    scheduledAutomation: opts?.scheduledAutomation !== undefined,
  });
  // An internal turn carries its producer's route. The session-stable prompt describes the
  // session's recorded conversation, so every turn in the session renders the same bytes;
  // the event's own route still decides delivery.
  const storedConversation =
    isSyntheticTurn &&
    sessionEntry &&
    (sessionEntry.delivery?.kind === "internal" || sessionEntry.delivery?.kind === "external")
      ? prepareReplyConversation({
          sessionEntry,
          ctx: {
            InternalTurnSource: "event",
            ChatType:
              sessionEntry.delivery?.kind === "internal" ? sessionEntry.chatType : undefined,
          },
        })
      : undefined;
  const stored = storedConversation?.fields.ChatType ? storedConversation : undefined;
  const stableConversationCtx = stored
    ? {
        ...promptSessionCtx,
        ...stored.fields,
        Provider: stored.fields.Provider ?? promptSessionCtx.Provider,
        Surface: stored.fields.Surface ?? promptSessionCtx.Surface,
      }
    : promptSessionCtx;
  const sessionPromptSourceReplyDeliveryMode =
    (stored ? undefined : opts?.sessionPromptSourceReplyDeliveryMode) ??
    (isSyntheticTurn && sessionEntry
      ? await resolveSessionStableReplyMode({
          cfg,
          ctx: { ...stableConversationCtx, CommandAuthorized: false },
          sessionEntry,
          sessionAgentId: agentId,
          sessionKey,
          sessionStore,
          turnModelOverride: opts?.modelOverride,
        })
      : sourceReplyDeliveryMode);
  const useFastReplyRuntime = shouldUseReplyFastTestRuntime({
    cfg,
    isFastTestEnv: isFastTestRuntimeEnv(),
  });
  const thinkingRuntime = resolveEffectiveAgentRuntime({
    cfg,
    provider,
    modelId: model,
    agentId,
    sessionKey: runtimePolicySessionKey,
    sessionEntry,
  });
  const fullAccessState = resolveEmbeddedFullAccessState({
    execElevated: {
      enabled: elevatedEnabled,
      allowed: elevatedAllowed,
      defaultLevel: resolvedElevatedLevel ?? "off",
    },
  });

  const isFirstTurnInSession = isNewSession || !systemSent;
  const isGroupChat =
    promptSessionCtx.ChatType === "group" || promptSessionCtx.ChatType === "channel";
  const groupParticipation =
    isGroupChat &&
    !isSyntheticTurn &&
    inboundEventKind !== "room_event" &&
    promptSessionCtx.WasMentioned !== true &&
    !isExplicitCommandTurnContext(promptSessionCtx, cfg) &&
    (conversation.activation ?? defaultActivation) === "always"
      ? {
          agentName: normalizeOptionalString(resolveAgentIdentity(cfg, agentId)?.name),
          replyToText: sessionCtx.ReplyToBody,
        }
      : undefined;
  const { typingPolicy, suppressTyping } = resolveRunTypingPolicy({
    requestedPolicy: opts?.typingPolicy,
    suppressTyping: opts?.suppressTyping === true,
    originatingChannel: ctx.OriginatingChannel,
  });
  const typingMode = resolveTypingMode({
    configured: resolveAgentConfig(cfg, agentId)?.typingMode ?? agentCfg?.typingMode,
    isGroupChat,
    wasMentioned: ctx.WasMentioned === true,
    typingPolicy,
    suppressTyping,
    sourceReplyDeliveryMode,
  });
  const shouldInjectGroupIntro = Boolean(
    isGroupChat && (isFirstTurnInSession || sessionEntry?.groupActivationNeedsSystemIntro),
  );
  const event = opts?.internalEventExecution;
  const recoveredUnansweredExec =
    event?.execSourceRunId &&
    !event.execRequestOwners?.length &&
    sessionEntry?.suppressErrorNotice &&
    (sessionEntry.status === "failed" || sessionEntry.status === "timeout") &&
    matchesExecRequestTurn({ runId: sessionEntry.lastRunId }, { runId: event.execSourceRunId });
  const terminalReplyExpectation =
    opts?.replyExpectation ??
    (recoveredUnansweredExec
      ? "result-required"
      : resolveSourceReplyExpectation({
          ctx: promptSessionCtx,
          cfg,
          scheduledAutomation: opts?.scheduledAutomation !== undefined,
        }));
  const isStableGroupChat =
    stableConversationCtx.ChatType === "group" || stableConversationCtx.ChatType === "channel";
  const stableGroup = !isStableGroupChat
    ? undefined
    : stored
      ? {
          activation: stored.activation,
          defaultActivation: defaultGroupActivation(
            await resolveGroupRequireMention({ cfg, group: stored.group }),
          ),
        }
      : { activation: conversation.activation, defaultActivation };
  const { sourceConversationContextByMode, assessedConversationContextByMode } =
    buildSourceConversationContexts({
      sessionCtx: stableConversationCtx,
      group: stableGroup,
      participationEligible: Boolean(groupParticipation),
    });
  const sessionPromptMode = sessionPromptSourceReplyDeliveryMode ?? "automatic";
  const sessionStableConversationContext = sourceConversationContextByMode[sessionPromptMode];
  const replyOperationRunState = resolveReplyOperationRunState(opts);
  const setReplyCompletion = (evidence: Parameters<typeof resolveReplyCompletion>[1]) => {
    if (replyOperationRunState) {
      replyOperationRunState.replyCompletion = resolveReplyCompletion(
        terminalReplyExpectation,
        evidence,
      );
    }
  };
  setReplyCompletion("empty");
  const groupSystemPrompt = normalizeOptionalString(promptSessionCtx.GroupSystemPrompt) ?? "";
  const inboundMetaPrompt = buildInboundMetaSystemPrompt(
    isNewSession ? promptSessionCtx : { ...promptSessionCtx, ThreadStarterBody: undefined },
    cfg,
    { includeFormattingHints: !useFastReplyRuntime },
  );
  const execOverridePromptHint = buildExecOverridePromptHint({
    execOverrides,
    elevatedLevel: resolvedElevatedLevel,
    fullAccessAvailable: fullAccessState.available,
    fullAccessBlockedReason: fullAccessState.blockedReason,
  });
  const staticSystemPromptParts = [
    sessionStableConversationContext,
    groupSystemPrompt,
    execOverridePromptHint,
  ].filter(Boolean);
  const turnContextText = [
    inboundMetaPrompt,
    sessionStableConversationContext,
    execOverridePromptHint,
    sessionEntry?.createdSurface === "side-chat" && sessionEntry.forkSource
      ? [
          "## Side chat",
          `This conversation started as a side chat. Parent session key: ${JSON.stringify(sessionEntry.forkSource.sessionKey)}.`,
          "Treat inherited history as background, not an assignment. Answer the user here. The parent may still be working independently; check its current history when needed and permitted.",
          "Do not continue the parent's work or send conclusions back unless the user asks. Handle new requests under this session's normal permissions.",
        ].join("\n")
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
  const extraSystemPromptParts = [turnContextText, groupSystemPrompt].filter(Boolean);
  const extraSystemPromptTurnContext = turnContextText
    ? { start: 0, text: turnContextText }
    : undefined;
  const sourceConversationContextPromptOffset = sessionStableConversationContext
    ? inboundMetaPrompt
      ? inboundMetaPrompt.length + 2
      : 0
    : undefined;
  const extraSystemPromptStatic = staticSystemPromptParts.join("\n\n");
  const cliSessionBindingFacts = {
    extraSystemPromptStatic,
    ...(sessionPromptSourceReplyDeliveryMode
      ? { sourceReplyDeliveryMode: sessionPromptSourceReplyDeliveryMode }
      : {}),
  };
  const silentReplyPromptMode: SilentReplyPromptMode =
    isInternalPromptChannel ||
    terminalReplyExpectation === "result-required" ||
    sessionStableConversationContext ||
    sourceReplyDeliveryMode === "message_tool_only"
      ? "none"
      : "generic";
  const baseBody = sessionCtx.agentText ?? "";
  const rawBodyTrimmed = (ctx.commandText ?? "").trim();
  const baseBodyTrimmedRaw = baseBody.trim();
  const normalizedCommandBody = command.commandBodyNormalized.trim();
  const softResetTriggered = command.softResetTriggered === true;
  const softResetTail = command.softResetTail?.trim() ?? "";
  const effectiveResetTriggered = resetTriggered || softResetTriggered;
  const sourceInput = readReplySourceInput(opts);
  if (sourceInput) {
    const policy = useFastReplyRuntime
      ? { mode: "collect" as const, debounceMs: 0, cap: 1, dropPolicy: "summarize" as const }
      : resolveQueueSettings({
          cfg,
          channel: sessionCtx.Provider,
          chatType: sessionCtx.ChatType,
          sessionEntry,
          inlineMode: effectiveQueueMode,
          inlineOptions: params.perMessageQueueOptions,
        });
    updateSessionControllerSourcePolicy(sourceInput, {
      ...policy,
      mode:
        inboundEventKind === "room_event"
          ? "followup"
          : effectiveResetTriggered
            ? "interrupt"
            : policy.mode,
    });
  }
  const hasCurrentReplyTargetContext =
    hasReplyTargetContext(ctx) || hasReplyTargetContext(sessionCtx);
  const isWholeMessageCommand =
    normalizedCommandBody === rawBodyTrimmed ||
    normalizedCommandBody === rawBodyTrimmed.toLowerCase();
  const isResetOrNewCommand = /^\/(new|reset)(?:\s|$)/i.test(normalizedCommandBody);
  const commandTurn = resolveCommandTurnContext(ctx);
  const canInterpretCommands =
    ctx.CommandInterpretationSuppressed !== true && !isExplicitFollowupCommandTurn(ctx);
  const isRegisteredWholeMessageCommand =
    isWholeMessageCommand && (hasControlCommand(rawBodyTrimmed, cfg) || isResetOrNewCommand);
  const isActiveCommandTurn =
    canInterpretCommands &&
    (isNativeCommandTurn(commandTurn) ||
      (allowTextCommands &&
        (isTextSlashCommandTurn(commandTurn) || isRegisteredWholeMessageCommand)));
  if (
    isActiveCommandTurn &&
    (!commandAuthorized || !command.isAuthorizedSender) &&
    isRegisteredWholeMessageCommand
  ) {
    setReplyCompletion("blocked");
    opts?.onDeliberateSilentTerminalReply?.();
    return finishReplyPreparation(typing);
  }
  const isBareNewOrReset = /^\/(new|reset)$/i.test(normalizedCommandBody);
  const isBareSessionReset =
    canInterpretCommands &&
    (softResetTriggered ||
      (isNewSession &&
        (isBareNewOrReset ||
          (!hasCurrentReplyTargetContext &&
            baseBodyTrimmedRaw.length === 0 &&
            rawBodyTrimmed.length > 0))));
  const startupAction =
    softResetTriggered || /^\/reset(?:\s|$)/i.test(normalizedCommandBody) ? "reset" : "new";
  const sessionWorkspaceOverride = resolveIngressWorkspaceOverrideForSessionRun({
    spawnedBy: sessionEntry?.spawnedBy,
    workspaceDir: sessionEntry?.spawnedWorkspaceDir,
    cwd: sessionEntry?.spawnedCwd,
  });
  if (opts?.scheduledAutomation) {
    opts.abortSignal?.throwIfAborted();
    opts.queuedFollowupAbortSignal?.throwIfAborted();
    opts.replyOperation?.abortSignal.throwIfAborted();
    opts.internalEventExecution?.assertCurrent?.();
    opts.scheduledAutomation.assertCurrent();
  }
  const workspaceDir = sessionWorkspaceOverride ?? configuredWorkspaceDir;
  const bareResetPromptState =
    isBareSessionReset && workspaceDir
      ? await resolveBareSessionResetPromptState({
          cfg,
          workspaceDir,
          isPrimaryRun: !isSubagentSessionKey(sessionKey) && !isAcpSessionKey(sessionKey),
          isCanonicalWorkspace: !sessionWorkspaceOverride,
          hasBootstrapFileAccess: () =>
            resolveBareResetBootstrapFileAccess({
              cfg,
              agentId,
              sessionKey,
              workspaceDir,
              modelProvider: provider,
              modelId: model,
            }),
        })
      : null;
  const startupContextPrelude =
    isBareSessionReset &&
    bareResetPromptState?.shouldPrependStartupContext !== false &&
    shouldApplyStartupContext({ cfg, action: startupAction })
      ? await buildSessionStartupContextPrelude({ workspaceDir, cfg })
      : null;
  const baseBodyFinal = isBareSessionReset ? (bareResetPromptState?.prompt ?? "") : baseBody;
  const hasUserBody =
    baseBodyFinal.trim().length > 0 ||
    softResetTail.length > 0 ||
    hasInboundHistoryBody(sessionCtx) ||
    hasCurrentReplyTargetContext;
  const hasMediaAttachment = hasInboundMedia(sessionCtx) || (opts?.images?.length ?? 0) > 0;
  if (!hasUserBody && !hasMediaAttachment) {
    if (!suppressTyping) {
      await typing.onReplyStart();
    }
    return finishReplyPreparation(typing, () => ({
      text: "OpenClaw received no text. Send a message with text or add a caption.",
    }));
  }

  const requestGitCredit = !isInternalEvent
    ? await resolveRequestGitCoauthorPrompt({
        config: cfg,
        agentId,
        sessionKey,
        requesterProfileId: getRequesterProfile(ctx)?.id ?? readSessionInputProfileId(ctx),
      })
    : undefined;
  const envelopeOptions = resolveEnvelopeFormatOptions(cfg);
  // Gateway-validated `@agent` selections become a trusted, model-only routing hint.
  const agentMentionTargets = isInternalEvent
    ? []
    : (ctx.AgentMentions ?? sessionCtx.AgentMentions ?? []);
  const agentMentionInstruction =
    agentMentionTargets.length > 0
      ? buildAgentMentionInstruction({
          cfg,
          requesterAgentId: agentId,
          targets: agentMentionTargets,
          sessionsSendAvailable: isSessionsSendAvailableForRun({
            cfg,
            agentId,
            disableTools: opts?.disableTools,
            toolsAllow: opts?.toolsAllow,
            modelProvider: provider,
            modelId: model,
          }),
        })
      : undefined;
  const inboundUserContextSessionCtx = isNewSession
    ? {
        ...sessionCtx,
        ...(normalizeOptionalString(sessionCtx.ThreadHistoryBody)
          ? { InboundHistory: undefined, ThreadStarterBody: undefined }
          : {}),
      }
    : { ...sessionCtx, ThreadStarterBody: undefined };
  let inboundContextSessionEntry = isInternalEvent
    ? undefined
    : ((sessionKey !== undefined ? sessionStore?.[sessionKey] : undefined) ??
      sessionEntryHandle?.getCurrent() ??
      sessionEntry);
  const requester = getRequesterProfile(inboundUserContextSessionCtx);
  const attributionEnabled = !isInternalEvent
    ? await preparePrAttribution({
        requesterProfileId: requester?.id,
        sessionKey,
        incognito: inboundContextSessionEntry?.incognito,
      })
    : () => false;
  const attributionPrompt = () => {
    const prompt = buildPrAttributionPrompt(
      Boolean(requester?.isCurrent()) &&
        attributionEnabled() &&
        !inboundContextSessionEntry?.incognito,
    );
    return prompt ? `${markInboundContextLabel("PR attribution:")}\n${prompt}` : "";
  };
  const buildInboundContextState = () => {
    const context = isInternalEvent
      ? undefined
      : buildInboundUserContext(
          inboundUserContextSessionCtx,
          envelopeOptions,
          inboundContextSessionEntry,
          !isBareSessionReset &&
            !isSyntheticTurn &&
            inboundEventKind === "user_request" &&
            !(isNewSession && normalizeOptionalString(sessionCtx.ThreadHistoryBody))
            ? opts?.pendingGroupHistory
            : undefined,
        );
    return {
      pendingGroupHistory: context?.pendingGroupHistory,
      activeGoalContext: formatActiveGoalContext(inboundContextSessionEntry),
      hasInboundHistory: context?.hasHistory ?? false,
      inboundUserContext: isInternalEvent
        ? ""
        : [attributionPrompt(), context?.text].filter(Boolean).join("\n\n"),
    };
  };
  let { activeGoalContext, inboundUserContext, hasInboundHistory, pendingGroupHistory } =
    buildInboundContextState();
  const refreshInboundContextAfterAdmissionWait = () => {
    if (isInternalEvent) {
      return;
    }
    inboundContextSessionEntry =
      sessionEntryHandle?.getCurrent() ??
      (sessionKey !== undefined ? sessionStore?.[sessionKey] : undefined) ??
      sessionEntry;
    ({ activeGoalContext, inboundUserContext, hasInboundHistory, pendingGroupHistory } =
      buildInboundContextState());
  };
  const inboundUserContextPromptJoiner = resolveInboundUserContextPromptJoiner(sessionCtx);
  function resolveRoomEventBody(): string {
    const hasBaseBody = Boolean(normalizeOptionalString(baseBodyFinal));
    const hasCompletedAudioBody =
      hasBaseBody &&
      [ctx, sessionCtx].some(
        (context) =>
          context.MediaUnderstanding?.some((output) => output.kind === "audio.transcription") &&
          baseBodyFinal === context.agentText,
      );
    const authoredText = (context: typeof ctx) => {
      const text = normalizeOptionalString(context.commandText);
      return text && (normalizeOptionalString(readChannelCommandSource(context)?.text) ?? text);
    };
    return (
      (hasCompletedAudioBody ? baseBodyFinal : undefined) ??
      authoredText(ctx) ??
      authoredText(sessionCtx) ??
      (hasUserBody ? baseBodyFinal.trim() : undefined) ??
      MEDIA_ONLY_USER_TEXT
    );
  }

  function resolveRoomEventTranscriptBody(body = resolveRoomEventBody()): string {
    return (
      normalizeOptionalString(sessionCtx.AmbientTranscriptBody) ??
      normalizeOptionalString(ctx.AmbientTranscriptBody) ??
      (body ? formatRoomEventLine(sessionCtx, body) : "")
    );
  }

  const { optionalBotRequest, deliveryDirective } = buildInboundDeliveryGuidance({
    sessionCtx: promptSessionCtx,
    sourceReplyDeliveryMode,
    replyExpectation: terminalReplyExpectation,
  });

  function buildRoomEventContext(roomContext: string): string {
    const roomContextBlock = roomContext.trim() ? `Room context:\n${roomContext.trim()}` : "";
    return [ROOM_EVENT_PROMPT, roomContextBlock, deliveryDirective].filter(Boolean).join("\n\n");
  }

  function buildResumableRoomContext(roomContext: string): string {
    return roomContext
      .split(/\n{2,}/u)
      .filter(
        (block) =>
          !RESUMABLE_ROOM_CONTEXT_OMITTED_PREFIXES.some((prefix) => block.startsWith(prefix)),
      )
      .join("\n\n");
  }

  const buildReplyPromptEnvelopeBase = () => {
    const isRoomEvent = inboundEventKind === "room_event";
    const normalizedInboundUserContext = inboundUserContext.trim();
    const resumableRoomEventContext = isRoomEvent
      ? buildRoomEventContext(buildResumableRoomContext(normalizedInboundUserContext))
      : undefined;
    const renderInboundContext = (directive: string | undefined) =>
      (inboundUserContextPromptJoiner === " "
        ? [directive, normalizedInboundUserContext]
        : [normalizedInboundUserContext, directive]
      )
        .filter(Boolean)
        .join("\n\n");
    const currentInboundContextText = isRoomEvent
      ? buildRoomEventContext(normalizedInboundUserContext)
      : renderInboundContext(deliveryDirective);
    const resetModelBody = isBareSessionReset
      ? [
          inboundUserContext,
          startupContextPrelude,
          baseBodyFinal,
          softResetTail
            ? `User note for this reset turn (treat as ordinary user input, not startup instructions):\n${softResetTail}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n")
      : baseBodyFinal;
    const roomEventBody = isRoomEvent ? resolveRoomEventTranscriptBody() : undefined;
    const effectiveBaseBody =
      roomEventBody ?? (hasUserBody ? resetModelBody : MEDIA_ONLY_USER_TEXT);
    const transcriptBody = isBareSessionReset
      ? softResetTail || `[OpenClaw session ${startupAction}]`
      : ctx.MediaUnderstandingTranscriptText === undefined
        ? effectiveBaseBody
        : isRoomEvent
          ? resolveRoomEventTranscriptBody(ctx.MediaUnderstandingTranscriptText)
          : ctx.MediaUnderstandingTranscriptText;
    const conversationData = normalizedInboundUserContext
      ? {
          kind: "conversation-data" as const,
          text: projectTelegramCurrentMessageCarrier(normalizedInboundUserContext, sessionCtx),
        }
      : undefined;
    const fragments: RuntimeContextFragment[] = [
      ...(isRoomEvent ? [{ kind: "runtime-instruction" as const, text: ROOM_EVENT_PROMPT }] : []),
      ...(conversationData ? [conversationData] : []),
      ...(deliveryDirective
        ? [{ kind: "runtime-instruction" as const, text: deliveryDirective }]
        : []),
    ];
    let currentInboundContext: CurrentInboundPromptContext | undefined =
      !isBareSessionReset && currentInboundContextText
        ? {
            text: currentInboundContextText,
            fragments,
            ...(resumableRoomEventContext ? { resumableText: resumableRoomEventContext } : {}),
            promptJoiner: inboundUserContextPromptJoiner,
            ...(activeGoalContext ? { injectedGoalContexts: [activeGoalContext] } : {}),
          }
        : undefined;
    if (currentInboundContext && groupParticipation && optionalBotRequest) {
      currentInboundContext.participationAssessed = {
        text: renderInboundContext(MESSAGE_TOOL_ONLY_DELIVERY_HINT),
        fragments: fragments.map((fragment) =>
          fragment.kind === "runtime-instruction" && fragment.text === deliveryDirective
            ? Object.assign({}, fragment, { text: MESSAGE_TOOL_ONLY_DELIVERY_HINT })
            : fragment,
        ),
      };
    }
    if (params.workspaceNotice) {
      currentInboundContext = appendCurrentInboundContext(currentInboundContext, [
        { kind: "runtime-instruction", text: params.workspaceNotice },
      ]);
    }
    if (requestGitCredit) {
      currentInboundContext = appendCurrentInboundContext(currentInboundContext, [
        { kind: "runtime-instruction", text: requestGitCredit },
      ]);
    }
    if (agentMentionInstruction) {
      currentInboundContext = appendCurrentInboundContext(currentInboundContext, [
        agentMentionInstruction,
      ]);
    }

    return {
      effectiveBaseBody,
      transcriptBody,
      currentInboundContext,
      conversationData,
    };
  };

  const buildPromptBodies = (additions: {
    prefixedBody?: string;
    threadContextNote?: string;
    systemEventBlocks?: string[];
    media?: readonly MediaFact[];
  }) => {
    const base = buildReplyPromptEnvelopeBase();
    const generatedMedia = buildInboundMediaNoteProjection(ctx, params.unavailableMediaIndexes);
    const mediaNote = generatedMedia.text;
    const media = [...generatedMedia.media, ...normalizeMediaFacts(additions.media)];
    const prependMediaNote = (body: string): string =>
      mediaNote ? [mediaNote, body].filter(Boolean).join("\n").trim() : body;
    const sourceContext: RuntimeContextFragment[] = [
      additions.threadContextNote,
      ...(additions.systemEventBlocks ?? []),
      appendChannelPromptContext("", sessionCtx.ChannelPromptContext),
    ]
      .filter((text): text is string => Boolean(text?.trim()))
      .map((text) => ({ kind: "conversation-data", text }));
    const currentMessageMarker =
      terminalReplyExpectation === "optional"
        ? OPTIONAL_CURRENT_MESSAGE_MARKER
        : CURRENT_MESSAGE_MARKER;
    const marked =
      inboundEventKind !== "room_event" &&
      Boolean(
        additions.threadContextNote?.trim() ||
        (!isBareSessionReset && hasInboundHistory && inboundUserContextPromptJoiner !== " "),
      );
    if (marked) {
      sourceContext.push({ kind: "runtime-instruction", text: currentMessageMarker });
    }
    const baseFragmentCount =
      base.currentInboundContext?.fragments?.length ?? (base.currentInboundContext?.text ? 1 : 0);
    const threadContextSlot =
      opts?.turnAdoptionLifecycle?.queuedThreadStarter?.history &&
      !additions.threadContextNote?.trim() &&
      inboundEventKind !== "room_event" &&
      inboundUserContextPromptJoiner !== " "
        ? {
            at: baseFragmentCount,
            ...(marked
              ? {}
              : {
                  marker: {
                    at: baseFragmentCount + sourceContext.length,
                    text: currentMessageMarker,
                  },
                }),
          }
        : undefined;
    const annotateBody = (body: string) =>
      annotateInterSessionPromptText(prependMediaNote(body), sessionCtx.InputProvenance);
    const queuedBody = annotateBody(base.effectiveBaseBody);
    const lifecycle = opts?.turnAdoptionLifecycle;
    const read = lifecycle?.readQueuedEdit;
    const readEditedBodies =
      lifecycle?.admission === "exclusive" &&
      read &&
      inboundEventKind !== "room_event" &&
      !isBareSessionReset
        ? async () => {
            const latest = await read();
            if (latest === undefined) {
              return undefined;
            }
            const caption = readChannelCommandSource(sessionCtx)?.text ?? sessionCtx.RawBody ?? "";
            const raw = caption.trim();
            const outputs = sessionCtx.MediaUnderstanding ?? [];
            const render = (body: string) =>
              normalizeInboundTextNewlines(formatMediaUnderstandingBody({ body, outputs }));
            const original = render(raw);
            const body = render(latest);
            const pages = sessionCtx.LinkUnderstanding?.length
              ? normalizeInboundTextNewlines(`\n\n${sessionCtx.LinkUnderstanding.join("\n")}`)
              : undefined;
            const retainedPages = normalizeInboundTextNewlines(
              params.selectPreparedLinks?.(latest) ?? "",
            );
            const replace = (prepared: string) => {
              const text = normalizeInboundTextNewlines(prepared);
              if (latest === raw) {
                return text;
              }
              if (!text.startsWith(original)) {
                return undefined;
              }
              const tail = text.slice(original.length);
              const retained = pages && tail.endsWith(pages) ? tail.slice(0, -pages.length) : tail;
              return [body, retained.trim(), retainedPages].filter(Boolean).join("\n\n");
            };
            const agentText = replace(baseBodyFinal);
            const rebuildTranscript = () => {
              if (ctx.MediaUnderstandingTranscriptText === undefined) {
                return agentText;
              }
              const text = normalizeInboundTextNewlines(ctx.MediaUnderstandingTranscriptText);
              if (latest === raw) {
                return text;
              }
              const transcriptMedia = normalizeMediaFacts(sessionCtx.media);
              const audio = outputs.filter((output) => output.kind === "audio.transcription");
              if (audio.length > 0 || sessionCtx.Transcript?.trim()) {
                const transcript =
                  audio.length > 0
                    ? formatAudioTranscripts(
                        audio.filter(
                          (output) =>
                            transcriptMedia[output.attachmentIndex]?.transcribed === true &&
                            transcriptMedia[output.attachmentIndex]?.source !== "quote",
                        ),
                      )
                    : transcriptMedia.some(
                          (fact) =>
                            fact.transcribed &&
                            fact.source === "quote" &&
                            resolveMediaFactKind(fact) === "audio",
                        )
                      ? ""
                      : (sessionCtx.Transcript ?? "");
                const display = normalizeInboundTextNewlines(
                  formatAudioTranscriptForDisplay({ caption, transcript }),
                );
                const prior = pages && text.endsWith(pages) ? text.slice(0, -pages.length) : text;
                if (prior === display || (pages && prior === display.trim())) {
                  return [
                    formatAudioTranscriptForDisplay({ caption: latest, transcript }),
                    retainedPages,
                  ]
                    .filter(Boolean)
                    .join("\n\n");
                }
              }
              return replace(ctx.MediaUnderstandingTranscriptText);
            };
            const transcriptText = rebuildTranscript();
            if (agentText === undefined || transcriptText === undefined) {
              return undefined;
            }
            if (base.conversationData && inboundUserContextPromptJoiner === " ") {
              base.conversationData.text = projectTelegramCurrentMessageCarrier(
                inboundUserContext.trim(),
                {
                  ...sessionCtx,
                  agentText,
                  BodyForAgent: agentText,
                  Body: agentText,
                },
              );
            }
            return {
              prompt: annotateBody(agentText || MEDIA_ONLY_USER_TEXT),
              transcriptPrompt: prependMediaNote(transcriptText || MEDIA_ONLY_USER_TEXT),
              text: transcriptText,
            };
          }
        : undefined;
    return {
      inboundMediaIndexes: generatedMedia.mediaIndexes,
      ...(media.length > 0 ? { media } : {}),
      prefixedCommandBody: annotateBody(additions.prefixedBody ?? base.effectiveBaseBody),
      queuedBody,
      readEditedBodies,
      transcriptCommandBody:
        inboundEventKind === "room_event"
          ? base.transcriptBody
          : prependMediaNote(base.transcriptBody),
      transcriptBody: base.transcriptBody,
      pendingGroupHistory,
      currentInboundContext: withThreadContextSlot(
        sourceContext.length
          ? appendCurrentInboundContext(base.currentInboundContext, sourceContext)
          : base.currentInboundContext,
        threadContextSlot,
      ),
    };
  };

  const promptEnvelopeBase = buildReplyPromptEnvelopeBase();
  const prefixedBodyBase = applySessionHints({
    baseBody: promptEnvelopeBase.effectiveBaseBody,
    abortedLastRun,
    abortKey: command.abortKey,
  });
  const isGroupSession = sessionEntry?.chatType === "group" || sessionEntry?.chatType === "channel";
  const isMainSession = !isGroupSession && sessionKey === normalizeMainKey(sessionCfg?.mainKey);

  return {
    kind: "ready",
    params,
    runtimePolicySessionKey,
    explicitThinkingLevelOverride,
    effectiveQueueMode,
    traceRunPhase,
    promptSessionCtx,
    inboundEventKind,
    sourceReplyDeliveryMode,
    silentReplyPromptMode,
    useFastReplyRuntime,
    thinkingRuntime,
    fullAccessState,
    isFirstTurnInSession,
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
    skillsWorkspaceDir: configuredWorkspaceDir,
    hasUserBody,
    shouldInjectGroupIntro,
    typingMode,
    prefixedBodyBase,
    sessionEntry,
    isMainSession,
    buildPromptBodies,
    refreshInboundContextAfterAdmissionWait,
    terminalReplyExpectation,
    groupParticipation,
  } as const;
}

export type PreparedReplyRunContext = Extract<
  Awaited<ReturnType<typeof prepareReplyRunContext>>,
  { kind: "ready" }
>;
