import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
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
  resolveHumanSilentTurnPromptMode,
  resolveReplyCompletion,
} from "../../agents/reply-completion.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import type { SilentReplyPromptMode } from "../../agents/system-prompt.types.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { copyChannelParticipantAdmissionEvidence } from "../../channels/message-access/admission-evidence.js";
import { resolveCronSessionWorkspaceOwnershipError } from "../../cron/run-authority.js";
import { logVerbose } from "../../globals.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { normalizeMediaFacts, type MediaFact } from "../../media/media-facts.js";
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
import {
  isExplicitFollowupCommandTurn,
  isNativeCommandTurn,
  isTextSlashCommandTurn,
  resolveCommandTurnContext,
  resolveCommandTurnTargetSessionKey,
} from "../command-turn-context.js";
import { isExplicitCommandTurnContext } from "../command-turn-detection.js";
import { resolveEnvelopeFormatOptions } from "../envelope.js";
import { buildInboundMediaNoteProjection } from "../media-note.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";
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
import { buildInboundDeliveryGuidance, buildSourceConversationContexts } from "./groups.js";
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
import { resolveQueueSettings } from "./queue/settings-runtime.js";
import { evaluateReplyGate, resolveReplyGateSettings } from "./reply-gate.js";
import {
  resolveReplyOperationRunState,
  suppressVisibleReply,
} from "./reply-operation-run-state.js";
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
const RESUMABLE_ROOM_CONTEXT_OMITTED_PREFIXES = [
  "Conversation context (chronological, selected for current message):",
  "Chat history since last reply:",
  "Recent chat history:",
];

/** Fork seam (reply gate): the conversation type the reply policy applies to. */
function resolveReplyPolicyConversationType(
  ctx: Pick<
    MsgContext,
    "ChatType" | "CommandSource" | "CommandTargetSessionKey" | "CommandTurn" | "SessionKey"
  >,
  inboundSessionKey?: string,
): "direct" | "group" | undefined {
  const sourceSessionKey = inboundSessionKey ?? ctx.SessionKey;
  const targetSessionKey = resolveCommandTurnTargetSessionKey(ctx);
  if (targetSessionKey && targetSessionKey !== sourceSessionKey) {
    return undefined;
  }
  const chatType = normalizeChatType(ctx.ChatType);
  return chatType === "channel" ? "group" : chatType;
}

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
  // Internal follow-ups retain session delivery policy in CLI binding facts;
  // their per-turn delivery mode must not rotate a reusable CLI session.
  const isSyntheticTurn = isSyntheticSourceReplyTurn({
    inputProvenance: promptSessionCtx.InputProvenance,
    scheduledAutomation: opts?.scheduledAutomation !== undefined,
  });
  const sessionPromptSourceReplyDeliveryMode =
    opts?.sessionPromptSourceReplyDeliveryMode ??
    (isSyntheticTurn && sessionEntry
      ? await resolveSessionStableReplyMode({
          cfg,
          ctx: { ...promptSessionCtx, CommandAuthorized: false },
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
  const terminalReplyExpectation =
    opts?.replyExpectation ??
    resolveSourceReplyExpectation({
      ctx: promptSessionCtx,
      cfg,
      scheduledAutomation: opts?.scheduledAutomation !== undefined,
    });
  const { sourceConversationContextByMode, assessedConversationContextByMode } =
    buildSourceConversationContexts({
      sessionCtx: promptSessionCtx,
      group: isGroupChat ? { activation: conversation.activation, defaultActivation } : undefined,
      participationEligible: Boolean(groupParticipation),
    });
  // CLI bindings retain their ordinary creation-time prompt; the selected turn
  // component is projected separately after participation has been assessed.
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
    if (!sessionKey) {
      throw new Error("A scheduled session turn requires its admitted session key");
    }
    const ownershipError = resolveCronSessionWorkspaceOwnershipError({
      cfg,
      agentId,
      sessionKey,
      admissionSource: opts.scheduledAutomation.admissionSource,
      ownerSessionKey: opts.scheduledAutomation.job.owner?.sessionKey,
      hasWorkspaceBinding: Boolean(sessionWorkspaceOverride || sessionEntry?.worktree),
    });
    if (ownershipError) {
      throw new Error(ownershipError);
    }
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
  // Directive routing already owns stripping and authorization; prepared text is final.
  const baseBodyFinal = isBareSessionReset ? (bareResetPromptState?.prompt ?? "") : baseBody;
  const hasUserBody =
    baseBodyFinal.trim().length > 0 ||
    softResetTail.length > 0 ||
    hasInboundHistoryBody(sessionCtx) ||
    hasCurrentReplyTargetContext;
  const hasMediaAttachment = hasInboundMedia(sessionCtx) || (opts?.images?.length ?? 0) > 0;
  if (!hasUserBody && !hasMediaAttachment) {
    // Skip onReplyStart when typing is suppressed (e.g. sendPolicy deny) —
    // otherwise channels that wire onReplyStart to typing indicators leak
    // visible signals even though outbound delivery is suppressed.
    if (!suppressTyping) {
      await typing.onReplyStart();
    }
    return finishReplyPreparation(typing, () => ({
      text: "I didn't receive any text in your message. Please resend or add a caption.",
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
  // Reply gate precedence (each step can only narrow, never widen, the previous one):
  //   excluded turn (DM / internal / heartbeat / synthetic / command / scheduled)
  //   -> existing admission and mention rules (already applied upstream of this function)
  //   -> existing silent-reply policy -> reply gate -> normal reply.
  // Stage 1 decides the POST, not the turn: the turn always runs (context, memory, tools), and a
  // needs_reply=false verdict only sets the per-turn visibleReplySuppression fact, which the
  // delivery owners fold into their existing suppression. Any gate failure replies normally
  // (fail-open).
  // Stage 2 (separate opt-in, `skipTurn`) decides the TURN: with both `needs_reply` and
  // `needs_action` cleanly false the whole run is skipped before any context is assembled, so no
  // tool can execute. `needs_action` decides only whether the turn starts; it authorizes or
  // forbids no tool and reaches no tool-policy, authority, approval, admission or delivery path.
  // Both stages are read from the same single decision call.
  //
  // Truth table (stage-1 `enabled` / `skipTurn.enabled` / verdict -> result):
  //   true  / false / reply=false, any action -> post suppressed, turn runs (stage-1 behaviour)
  //   true  / false / reply=true              -> normal
  //   true  / true  / reply=false, action=false -> turn SKIPPED
  //   true  / true  / reply=false, action=true  -> post suppressed, turn runs (may act)
  //   true  / true  / reply=true, any           -> normal
  //   false / true  / reply=false, action=false -> turn SKIPPED, post untouched by stage 1
  //   false / true  / reply=false, action=true  -> turn runs, post NOT suppressed (stage 1 off)
  //   false / false / any                       -> gate never called
  //   any   / any   / unavailable               -> fail-open: turn runs, no suppression
  // Heartbeat turns run as scheduled automations (upstream #180563); the scheduledAutomation and
  // synthetic-turn exclusions below cover them.
  const silentReplyConversationType = resolveReplyPolicyConversationType(
    promptSessionCtx,
    ctx.SessionKey,
  );
  const replyGateSettings =
    isGroupChat &&
    silentReplyConversationType === "group" &&
    !isInternalEvent &&
    !isSyntheticTurn &&
    !isActiveCommandTurn &&
    opts?.scheduledAutomation === undefined
      ? resolveReplyGateSettings({
          cfg,
          surface: promptSessionCtx.Surface ?? promptSessionCtx.Provider,
          conversationType: silentReplyConversationType,
          sessionKey: runtimePolicySessionKey,
        })
      : undefined;
  const replyGateText = `${baseBodyFinal}${softResetTail ? `\n${softResetTail}` : ""}`.trim();
  let replyGateSuppressed = false;
  if ((replyGateSettings?.enabled || replyGateSettings?.skipTurn.enabled) && replyGateText) {
    const verdict = await evaluateReplyGate({
      cfg,
      agentId,
      settings: replyGateSettings,
      text: replyGateText,
      history: promptSessionCtx.InboundHistory?.map((entry) => ({
        sender: entry.sender,
        body: entry.body,
      })),
      metadata: {
        channel: promptSessionCtx.Surface ?? promptSessionCtx.Provider,
        chatType: promptSessionCtx.ChatType,
        senderId: promptSessionCtx.SenderId,
        senderName: promptSessionCtx.SenderName,
        senderIsPrincipal: command.senderIsOwner,
        wasMentioned: promptSessionCtx.WasMentioned,
        mentionSource: promptSessionCtx.MentionSource,
        explicitlyMentionedBot: promptSessionCtx.ExplicitlyMentionedBot,
      },
      signal: opts?.abortSignal,
    });
    if (replyGateSettings?.enabled && verdict.decision === "suppress-post") {
      logVerbose(
        `reply gate: suppress-post (reply=${verdict.probability}, action=${verdict.actionProbability}, latency=${Math.round(verdict.latencyMs ?? 0)}ms)`,
      );
      suppressVisibleReply(replyOperationRunState);
      replyGateSuppressed = true;
    }
    // Stage 2: skip the whole turn. Only a real verdict may skip; `unavailable` is fail-open. The
    // boundary is exact: `actionProbability === actionThreshold` does NOT skip.
    if (
      replyGateSettings?.skipTurn.enabled &&
      verdict.decision !== "unavailable" &&
      verdict.needsReply === false &&
      verdict.needsAction === false &&
      verdict.actionProbability !== undefined &&
      verdict.actionProbability < replyGateSettings.skipTurn.actionThreshold
    ) {
      logVerbose(
        `reply gate: skip turn (reply=${verdict.probability}, action=${verdict.actionProbability}, latency=${Math.round(verdict.latencyMs ?? 0)}ms)`,
      );
      setReplyCompletion("blocked");
      opts?.onDeliberateSilentTerminalReply?.();
      return finishReplyPreparation(typing);
    }
  }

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
  // Metadata, conversation guidance and exec state vary per turn; configured policy does not.
  // CLI binding facts keep the exec hint, so CLI session reuse is unchanged.
  const turnContextText = [
    inboundMetaPrompt,
    sessionStableConversationContext,
    execOverridePromptHint,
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
      : resolveHumanSilentTurnPromptMode(params, promptSessionCtx, terminalReplyExpectation);

  const envelopeOptions = resolveEnvelopeFormatOptions(cfg);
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
  // Current human context reaches all harnesses without changing the stable system/tool prefix.
  const attributionPrompt = () => {
    const prompt = buildPrAttributionPrompt(
      Boolean(requester?.isCurrent()) &&
        attributionEnabled() &&
        !inboundContextSessionEntry?.incognito,
    );
    return prompt ? `${markInboundContextLabel("PR attribution:")}\n${prompt}` : "";
  };
  // Synthetic turns retain routing facts without inventing user-role inbound context.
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
    // Command text intentionally excludes machine transcripts. Prefer the
    // enriched body only when this event owns an audio output and the body is
    // still one of its canonical agent-text projections.
    return (
      (hasCompletedAudioBody ? baseBodyFinal : undefined) ??
      normalizeOptionalString(ctx.commandText) ??
      normalizeOptionalString(sessionCtx.commandText) ??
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

  // The current event itself is the user turn body; the context block carries
  // only the marker, the room backlog, and the reply-policy directive so no
  // fact is stated twice in one request.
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
    // Room-event turns and their transcript rows share one attributed chat line
    // so the active turn replays byte-identically as history; the room-event
    // marker and directive stay current-turn context only.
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
    const fragments: RuntimeContextFragment[] = [
      ...(isRoomEvent ? [{ kind: "runtime-instruction" as const, text: ROOM_EVENT_PROMPT }] : []),
      ...(normalizedInboundUserContext
        ? [
            {
              kind: "conversation-data" as const,
              text: projectTelegramCurrentMessageCarrier(normalizedInboundUserContext, sessionCtx),
            },
          ]
        : []),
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
    if (requestGitCredit) {
      currentInboundContext = appendCurrentInboundContext(currentInboundContext, [
        { kind: "runtime-instruction", text: requestGitCredit },
      ]);
    }

    return {
      effectiveBaseBody,
      transcriptBody,
      currentInboundContext,
    };
  };

  const buildPromptBodies = (additions: {
    prefixedBody?: string;
    threadContextNote?: string;
    systemEventBlocks?: string[];
    /** Facts whose model-facing projection is already present in the supplied body. */
    media?: readonly MediaFact[];
  }) => {
    const base = buildReplyPromptEnvelopeBase();
    const generatedMedia = buildInboundMediaNoteProjection(ctx);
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
    if (
      inboundEventKind !== "room_event" &&
      (additions.threadContextNote?.trim() ||
        (!isBareSessionReset && hasInboundHistory && inboundUserContextPromptJoiner !== " "))
    ) {
      sourceContext.push({
        kind: "runtime-instruction",
        text:
          terminalReplyExpectation === "optional"
            ? OPTIONAL_CURRENT_MESSAGE_MARKER
            : CURRENT_MESSAGE_MARKER,
      });
    }
    const annotateBody = (body: string) =>
      annotateInterSessionPromptText(prependMediaNote(body), sessionCtx.InputProvenance);
    return {
      inboundMediaIndexes: generatedMedia.mediaIndexes,
      ...(media.length > 0 ? { media } : {}),
      prefixedCommandBody: annotateBody(additions.prefixedBody ?? base.effectiveBaseBody),
      queuedBody: annotateBody(base.effectiveBaseBody),
      transcriptCommandBody:
        inboundEventKind === "room_event"
          ? base.transcriptBody
          : prependMediaNote(base.transcriptBody),
      transcriptBody: base.transcriptBody,
      pendingGroupHistory,
      currentInboundContext: sourceContext.length
        ? appendCurrentInboundContext(base.currentInboundContext, sourceContext)
        : base.currentInboundContext,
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
    typingMode: replyGateSuppressed ? "never" : typingMode,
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
