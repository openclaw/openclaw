import { t } from "../../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { MessageGroup as MessageGroupData } from "../../../lib/chat/chat-types.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { extractThinkingCached } from "../../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import { formatSenderLabel } from "../../../lib/chat/sender-label.ts";
import { gatewayClientKind } from "../../../lib/gateway-client-kind.ts";
import { resolveIdentityHue } from "../../../lib/identity-avatar.ts";
import { DEFAULT_AGENT_ID } from "../../../lib/sessions/session-key.ts";
import {
  assistantMessageCanOwnTurnActions,
  isProviderVoiceTranscript,
  resolveAssistantReplyPhase,
} from "../chat-assistant-reply.ts";
import { readPendingSendStatus } from "../chat-thread-items.ts";
import { hasForwardedSource } from "../chat-turn-boundary.ts";
import { workspaceResultConflictFromTranscript } from "../workspace-conflict.ts";
import {
  resolveFileLinkOwnerOptions,
  type NativeMessageGroupOptions,
} from "./chat-message-group-options.ts";
import {
  FULL_MESSAGE_RETRY_REVISION_LIMIT,
  hasMessageActionButtons,
  resolveMessageActionDetails,
} from "./chat-message-markdown-view.tsx";
import {
  isOwnSenderGroup,
  ownChannelProfile,
  isSourceOnlyUserGroup,
  resolveMessageGroupSenderLabel,
} from "./chat-message-sender.ts";
import { extractGroupMeta } from "./chat-message-timestamp-view.tsx";
import { NO_REPLY_LINE, resolveGroupReplyLine } from "./chat-reply-attribution.ts";

registerChatMessageMetadataEnglish();

export type GroupMessage = MessageGroupData["messages"][number];

export function prepareGroupMessage(
  group: MessageGroupData,
  item: MessageGroupData["messages"][number],
  opts: NativeMessageGroupOptions,
) {
  const source = prepareChatMessageRender(item.message);
  const role = normalizeRoleForGrouping(group.role);
  const ownsActions = role !== "assistant" || assistantMessageCanOwnTurnActions(item.message);
  const details = resolveMessageActionDetails(source, {
    ...opts,
    onReply: ownsActions ? opts.onReply : undefined,
    messageId: item.key,
    canFetchFullMessage: Boolean(opts.loadFullAssistantMessage && opts.sessionKey),
    senderLabel: resolveMessageGroupSenderLabel(group, opts),
  });
  // Only persisted group entries, never the transient streaming preview.
  if (
    role === "assistant" &&
    ownsActions &&
    details?.reactionMessageId &&
    details.markdown?.trim() &&
    !group.senderSession &&
    !hasForwardedSource(group) &&
    !opts.searchResult &&
    resolveAssistantReplyPhase(item.message) !== "commentary"
  ) {
    details.pluginMessageId = details.reactionMessageId;
  }
  const fullMessage = details?.fullMessage;
  if (fullMessage) {
    const { messageId } = fullMessage;
    const expansion = opts.getAssistantMessageExpansion?.(messageId);
    if (
      opts.loadFullAssistantMessage &&
      (!expansion ||
        (expansion.status === "error" && expansion.revision < FULL_MESSAGE_RETRY_REVISION_LIMIT))
    ) {
      opts.onToggleAssistantMessageExpanded?.(messageId);
    }
  }
  const pendingSend = role === "user" ? readPendingSendStatus(item.message, "footer") : null;
  return { item, source, actions: details, ownsActions, pendingSend };
}

export function prepareMessageGroupFrame(
  group: MessageGroupData,
  options: NativeMessageGroupOptions,
) {
  const sourceSessionKey = group.senderSession?.sessionKey;
  const opts = resolveFileLinkOwnerOptions(group, options);
  const normalizedRole = normalizeRoleForGrouping(group.role);
  const sourceOnly = isSourceOnlyUserGroup(group);
  const showAvatar =
    normalizedRole !== "user" || Boolean(group.sender || group.senderLabel?.trim());
  const assistantName = opts.assistantName ?? t("chat.messages.agentName");
  const isOwnGroup = isOwnSenderGroup(group, opts);
  const isPeerGroup =
    normalizedRole === "user" && Boolean(opts.userId && group.sender) && !isOwnGroup;
  const forwardedSource = hasForwardedSource(group);
  const isForwarded = normalizedRole === "assistant" && forwardedSource;
  const reply = opts.frameContent
    ? (opts.frameReplyLine ?? NO_REPLY_LINE)
    : resolveGroupReplyLine(group, opts.resolveReplyPreview, group.messages, opts);
  const author = ownChannelProfile(reply.sender, opts);
  const replyLine = author ? { ...reply, sender: author, name: author.name } : reply;
  const ownIdentity =
    group.sender?.identity ??
    (normalizedRole === "assistant"
      ? {
          type: "agent" as const,
          id: group.senderSession?.agentId ?? opts.agentId ?? DEFAULT_AGENT_ID,
        }
      : undefined);
  const replyIdentity = replyLine.sender?.identity;
  const showSenderName =
    !(
      ownIdentity &&
      replyIdentity?.type === ownIdentity.type &&
      replyIdentity.id === ownIdentity.id
    ) &&
    !isForwarded &&
    !sourceOnly &&
    showAvatar &&
    (normalizedRole !== "user" ||
      !isOwnGroup ||
      ownIdentity?.type === "observation" ||
      opts.showOwnSenderName !== false);
  const visibleSources = group.sourceClients?.filter((source) => {
    const kind = gatewayClientKind(source);
    return kind !== "web" && kind !== "app";
  });
  const who = resolveMessageGroupSenderLabel(group, opts);
  const suggestedByName = formatSenderLabel(group.suggestedBy);
  const suggestedByLabel = suggestedByName
    ? t("chat.messages.suggestedBy", { name: suggestedByName })
    : null;
  const roleClass =
    normalizedRole === "user" || normalizedRole === "assistant" || normalizedRole === "tool"
      ? normalizedRole
      : group.messages.every((item) => workspaceResultConflictFromTranscript(item.message))
        ? "workspace-conflict"
        : "other";
  const avatarPlacement = opts.avatarPlacement ?? "gutter";
  const meta = extractGroupMeta(group, opts.contextWindow ?? null);
  const turnDurationMs =
    normalizedRole === "assistant" && !group.isStreaming && group.runId && !forwardedSource
      ? opts.turnDurations?.get(group.runId)
      : undefined;

  const ownsRunFrame = opts.frameContent !== undefined;
  const isTurnBlock =
    normalizedRole === "tool" ||
    (normalizedRole === "assistant" &&
      !ownsRunFrame &&
      group.visibleContent === "none" &&
      group.messages.length > 0 &&
      group.messages.every(({ message }) => Boolean(extractThinkingCached(message)))) ||
    (group.messages.length > 0 &&
      group.messages.every(({ message }) => isProviderVoiceTranscript(message))) ||
    (normalizedRole === "assistant" &&
      !opts.searchResult &&
      !ownsRunFrame &&
      !isForwarded &&
      resolveAssistantReplyPhase(group.messages[0]?.message) === "commentary");
  const actionOwners = ownsRunFrame
    ? opts.frameActionOwner
      ? [opts.frameActionOwner]
      : []
    : group.messages;
  const preparedMessages = actionOwners.map((item) => prepareGroupMessage(group, item, opts));
  const lastMessageIndex = group.messages.length - 1;
  const last = preparedMessages.at(-1);
  const footerActionDetails = last?.actions ?? null;
  const footerActionMessageKey = last?.item.key;
  const pendingSend = last?.pendingSend ?? null;
  const isSteering = pendingSend?.state === "steering";
  const hasSteering =
    isSteering || preparedMessages.some((entry) => entry.pendingSend?.state === "steering");
  const sendNowSteer = isSteering
    ? preparedMessages.findLast(
        (entry) => entry.pendingSend?.state === "steering" && entry.pendingSend.sendNow,
      )?.pendingSend
    : undefined;
  const effectivePendingSend =
    pendingSend && isSteering && !pendingSend.sendNow && sendNowSteer?.steeringRunId
      ? { ...pendingSend, sendNow: true as const, steeringRunId: sendNowSteer.steeringRunId }
      : pendingSend;
  const hasUserFooterActions =
    normalizedRole === "user" &&
    !isSteering &&
    ((opts.onRewind && !opts.rewindDisabled) || hasMessageActionButtons(footerActionDetails, opts));
  const senderHue =
    isForwarded && sourceSessionKey
      ? resolveIdentityHue({ id: sourceSessionKey })
      : isPeerGroup && group.sender
        ? resolveIdentityHue(group.sender)
        : null;
  const waitingForPlacement =
    opts.queuedMessageAction?.id === pendingSend?.id &&
    opts.queuedMessageAction?.waitingForPlacement;
  const sendStatus =
    (effectivePendingSend?.state === "sending" ||
      effectivePendingSend?.state === "waiting-model") &&
    !waitingForPlacement
      ? null
      : effectivePendingSend;

  const inlineUserAvatar =
    normalizedRole === "user" &&
    avatarPlacement === "gutter" &&
    (isPeerGroup || Boolean(preparedMessages[lastMessageIndex]?.source.displayMarkdown));
  const hasAvatar =
    showAvatar &&
    opts.frameHeader !== false &&
    !isTurnBlock &&
    avatarPlacement === "gutter" &&
    (isForwarded || normalizedRole !== "assistant" || opts.showAssistantAvatar !== false);
  const holdsReplyRow = replyLine.state !== "hidden" && hasAvatar;
  return {
    group,
    options: opts,
    normalizedRole,
    showAvatar,
    assistantName,
    isOwnGroup,
    isPeerGroup,
    forwardedSource,
    isForwarded,
    replyLine,
    showSenderName,
    visibleSources,
    who,
    suggestedByLabel,
    avatarPlacement,
    meta,
    turnDurationMs,
    footerTimestamp:
      normalizedRole === "user"
        ? (last?.source.normalizedMessage.timestamp ?? group.timestamp)
        : group.timestamp,
    ownsRunFrame,
    isTurnBlock,
    preparedMessages,
    lastMessageIndex,
    footerActionDetails,
    footerActionMessageKey,
    rowReactions:
      normalizedRole === "assistant" &&
      !forwardedSource &&
      !opts.bubbleMode &&
      !isTurnBlock &&
      opts.frameFooter !== false,
    hasUserFooterActions,
    isSteering,
    hasSteering,
    sendStatus,
    inlineUserAvatar,
    hasAvatar,
    className: [
      "chat-group",
      roleClass,
      "chat-group--with-footer",
      {
        "chat-group--turn-block": isTurnBlock,
        "chat-group--latest-assistant": opts.latestAssistant,
        "chat-group--peer": isPeerGroup,
        "chat-group--forwarded": isForwarded,
        "chat-group--sender-tint": senderHue !== null,
        "chat-group--reply": holdsReplyRow,
        "chat-group--frame-fragment": opts.frameFooter === false,
        "chat-group--continued": Boolean(opts.frameGap),
        "chat-group--block-gap": opts.frameGap === "block",
        "chat-group--activity-gap": opts.frameGap === "activity",
        "chat-group--opening-gap": opts.frameGap === "opening",
      },
    ],
    senderHue,
    sessionKey: sourceSessionKey ?? undefined,
  };
}

export type MessageGroupFrame = ReturnType<typeof prepareMessageGroupFrame>;
