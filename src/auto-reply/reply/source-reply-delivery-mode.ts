import {
  isSyntheticSourceReplyTurn,
  resolveCommandReplyExpectation,
  resolveReplyExpectation,
  type ReplyExpectation,
} from "../../agents/reply-completion.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveSilentReplySettings } from "../../config/silent-reply.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasUnansweredUserReplyExecRequestOwner } from "../../infra/exec-request-context.js";
import {
  isExecCompletionInputProvenance,
  isInternalPluginEvent,
  isProgressCardRefreshInputProvenance,
} from "../../sessions/input-provenance.js";
import type { SessionSendPolicyDecision } from "../../sessions/send-policy.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { classifySilentReplyConversationType } from "../../shared/silent-reply-policy.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import { resolveCommandTurnContext } from "../command-turn-context.js";
import { isExplicitCommandTurnContext } from "../command-turn-detection.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";
import type { MsgContext } from "../templating.js";
import type { FollowupRun } from "./queue/types.js";

export type SourceReplyDeliveryModeContext = Pick<
  MsgContext,
  | "ChatType"
  | "SessionKey"
  | "InboundEventKind"
  | "Provider"
  | "Surface"
  | "ExplicitDeliverRoute"
  | "CommandAuthorized"
  | "CommandBody"
  | "CommandSource"
  | "CommandTurn"
  | "BotUsername"
  | "WasMentioned"
  | "MentionSource"
  | "InputProvenance"
  | "InternalEventReplyExpectation"
>;

export function isUnauthorizedTextSlashCommand(ctx: SourceReplyDeliveryModeContext): boolean {
  const commandTurn = resolveCommandTurnContext(ctx);
  return (
    commandTurn.kind === "text-slash" &&
    !commandTurn.authorized &&
    (commandTurn.commandName !== undefined || commandTurn.body?.trim().startsWith("/") === true)
  );
}

export function isInternalSourceReplyChannel(ctx: SourceReplyDeliveryModeContext): boolean {
  const providerChannel = normalizeMessageChannel(ctx.Provider);
  const surfaceChannel = normalizeMessageChannel(ctx.Surface);
  const currentSurface = providerChannel ?? surfaceChannel;
  return (
    currentSurface === INTERNAL_MESSAGE_CHANNEL &&
    (surfaceChannel === INTERNAL_MESSAGE_CHANNEL || !surfaceChannel) &&
    ctx.ExplicitDeliverRoute !== true
  );
}

export function resolveSourceReplyDeliveryMode(params: {
  cfg: OpenClawConfig;
  ctx: SourceReplyDeliveryModeContext;
  requested?: SourceReplyDeliveryMode;
  strictMessageToolOnly?: boolean;
  messageToolAvailable?: boolean;
  defaultVisibleReplies?: "automatic" | "message_tool";
}): SourceReplyDeliveryMode {
  if (params.strictMessageToolOnly === true) {
    return "message_tool_only";
  }
  if (params.ctx.InboundEventKind === "room_event" && !isInternalSourceReplyChannel(params.ctx)) {
    return "message_tool_only";
  }
  if (
    params.requested &&
    (params.requested !== "message_tool_only" || params.messageToolAvailable !== false)
  ) {
    return params.requested;
  }
  if (isExplicitCommandTurnContext(params.ctx, params.cfg)) {
    return "automatic";
  }
  const chatType = normalizeChatType(params.ctx.ChatType);
  const isGroup = chatType === "group" || chatType === "channel";
  if (isGroup && isUnauthorizedTextSlashCommand(params.ctx)) {
    return "message_tool_only";
  }
  const configuredMode = isGroup
    ? (params.cfg.messages?.groupChat?.visibleReplies ?? params.cfg.messages?.visibleReplies)
    : (params.cfg.messages?.visibleReplies ??
      (isInternalSourceReplyChannel(params.ctx) ? "automatic" : params.defaultVisibleReplies));
  return configuredMode === "message_tool" && params.messageToolAvailable !== false
    ? "message_tool_only"
    : "automatic";
}

export function resolveSourceReplyExpectation(params: {
  ctx: SourceReplyDeliveryModeContext;
  cfg: OpenClawConfig;
  scheduledAutomation?: boolean;
}): ReplyExpectation {
  if (params.scheduledAutomation) {
    return "optional";
  }
  const provenance = params.ctx.InputProvenance;
  if (
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === "plugins.install" || provenance.sourceTool === "mcp.authLogin") &&
    isInternalSourceReplyChannel(params.ctx)
  ) {
    return "required";
  }
  const commandExpectation = resolveCommandReplyExpectation({
    cfg: params.cfg,
    sessionKey: params.ctx.SessionKey,
    messageChannel: params.ctx.Provider ?? params.ctx.Surface,
    opts: { inputProvenance: provenance },
  });
  if (commandExpectation === "result-required") {
    return commandExpectation;
  }
  if (params.ctx.InternalEventReplyExpectation === "optional") {
    return "optional";
  }
  if (isSyntheticSourceReplyTurn({ inputProvenance: provenance })) {
    return "optional";
  }
  if (isExplicitCommandTurnContext(params.ctx, params.cfg)) {
    return "required";
  }
  if (params.ctx.InboundEventKind === "room_event") {
    return "optional";
  }
  const chatType = normalizeChatType(params.ctx.ChatType);
  const conversationType = classifySilentReplyConversationType({
    conversationType: chatType === "group" || chatType === "channel" ? "group" : chatType,
    sessionKey: params.ctx.SessionKey,
    surface: params.ctx.Surface ?? params.ctx.Provider,
  });
  if (
    conversationType === "group" &&
    (params.ctx.WasMentioned !== true || params.ctx.MentionSource === "implicit_thread") &&
    resolveSilentReplySettings({
      cfg: params.cfg,
      surface: params.ctx.Surface ?? params.ctx.Provider,
      conversationType: "group",
    }).policy === "allow"
  ) {
    return "optional";
  }
  return "required";
}

export function hasUnansweredExecRequestUserReply(
  run: Pick<
    FollowupRun["run"],
    "inputProvenance" | "internalEventExecution" | "scheduledAutomation"
  >,
): boolean {
  return (
    !run.scheduledAutomation &&
    isExecCompletionInputProvenance(run.inputProvenance) &&
    hasUnansweredUserReplyExecRequestOwner(run.internalEventExecution?.execRequestOwners)
  );
}

export function resolveEffectiveRunTerminalReplyExpectation(
  run: Pick<
    FollowupRun["run"],
    | "terminalReplyExpectation"
    | "inputProvenance"
    | "internalEventExecution"
    | "scheduledAutomation"
  >,
  fallback?: ReplyExpectation,
): ReplyExpectation | undefined {
  const expectation = run.terminalReplyExpectation ?? fallback;
  const markedExec =
    !run.scheduledAutomation &&
    run.internalEventExecution?.replyOnExit === true &&
    isExecCompletionInputProvenance(run.inputProvenance);
  return (markedExec || hasUnansweredExecRequestUserReply(run)) &&
    (expectation === undefined || expectation === "optional")
    ? "result-required"
    : expectation;
}

export function resolveFollowupReplyExpectation(turn: {
  queued: FollowupRun;
  config: OpenClawConfig;
  operation?: ReplyOperation;
}) {
  const { queued } = turn;
  return resolveReplyExpectation({
    replyOperation: turn.operation,
    terminalReplyExpectation: resolveEffectiveRunTerminalReplyExpectation(
      queued.run,
      resolveSourceReplyExpectation({
        ctx: {
          Provider: queued.run.messageProvider,
          SessionKey: queued.run.sessionKey,
          InboundEventKind: queued.currentInboundEventKind,
          InputProvenance: queued.run.inputProvenance,
        },
        cfg: turn.config,
        scheduledAutomation: queued.run.scheduledAutomation !== undefined,
      }),
    ),
  });
}

export function resolveSourceReplyVisibilityPolicy(params: {
  cfg: OpenClawConfig;
  ctx: SourceReplyDeliveryModeContext;
  scheduledAutomation?: boolean;
  requested?: SourceReplyDeliveryMode;
  strictMessageToolOnly?: boolean;
  sendPolicy: SessionSendPolicyDecision;
  suppressAcpChildUserDelivery?: boolean;
  explicitSuppressTyping?: boolean;
  shouldSuppressTyping?: boolean;
  messageToolAvailable?: boolean;
  sessionStableMessageToolAvailable?: boolean;
  defaultVisibleReplies?: "automatic" | "message_tool";
}) {
  const sourceReplyDeliveryMode = resolveSourceReplyDeliveryMode(params);
  const hasStableTurnOverride =
    !isSyntheticSourceReplyTurn({
      inputProvenance: params.ctx.InputProvenance,
      scheduledAutomation: params.scheduledAutomation,
    }) &&
    (isExplicitCommandTurnContext(params.ctx, params.cfg) ||
      (params.requested !== undefined && params.ctx.InboundEventKind !== "room_event"));
  const sessionStableSourceReplyDeliveryMode = hasStableTurnOverride
    ? sourceReplyDeliveryMode
    : resolveSourceReplyDeliveryMode({
        cfg: params.cfg,
        ctx: {
          ChatType: params.ctx.ChatType,
          Provider: params.ctx.Provider,
          Surface: params.ctx.Surface,
          ExplicitDeliverRoute: params.ctx.ExplicitDeliverRoute,
        },
        messageToolAvailable:
          params.sessionStableMessageToolAvailable ?? params.messageToolAvailable,
        defaultVisibleReplies: params.defaultVisibleReplies,
      });
  const sendPolicyDenied = params.sendPolicy === "deny";
  const progressRefresh = isProgressCardRefreshInputProvenance(params.ctx.InputProvenance);
  const internalPlugin = isInternalPluginEvent(params.ctx.InputProvenance);
  const suppressAutomaticSourceDelivery =
    progressRefresh || internalPlugin || sourceReplyDeliveryMode === "message_tool_only";
  const suppressDelivery = sendPolicyDenied || suppressAutomaticSourceDelivery;
  const deliverySuppressionReason = sendPolicyDenied
    ? "sendPolicy: deny"
    : internalPlugin
      ? "internal plugin event"
      : progressRefresh
        ? "progress card refresh"
        : suppressAutomaticSourceDelivery
          ? "sourceReplyDeliveryMode: message_tool_only"
          : "";

  const suppressTyping =
    progressRefresh ||
    internalPlugin ||
    sendPolicyDenied ||
    params.explicitSuppressTyping === true ||
    params.shouldSuppressTyping === true;

  return {
    sourceReplyDeliveryMode,
    sessionStableSourceReplyDeliveryMode,
    sendPolicyDenied,
    suppressAutomaticSourceDelivery,
    suppressDelivery,
    suppressHookUserDelivery: params.suppressAcpChildUserDelivery === true || suppressDelivery,
    suppressHookReplyLifecycle: suppressTyping || params.suppressAcpChildUserDelivery === true,
    suppressTyping,
    deliverySuppressionReason,
  };
}
