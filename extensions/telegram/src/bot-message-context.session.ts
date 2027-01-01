import { isSenderIdAllowed } from "openclaw/plugin-sdk/allow-from";
import {
  projectChannelCommandText,
  type BuildChannelInboundEventContextAsyncParams,
  type BuiltChannelInboundEventContext,
  formatMediaPlaceholderText,
  formatInboundEnvelope,
  formatInboundMediaUnavailableText,
  resolveEnvelopeFormatOptions,
  toLocationContext,
} from "openclaw/plugin-sdk/channel-inbound";
import { normalizeCommandBody } from "openclaw/plugin-sdk/command-surface";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import { timestampMsToIsoString } from "openclaw/plugin-sdk/number-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { evaluateSupplementalContextVisibility } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { telegramTopicOwnerId } from "./api-root.js";
import { normalizeAllowFrom } from "./bot-access.js";
import type { BuildTelegramInboundContextPayloadParams } from "./bot-message-context.session.types.js";
import type {
  TelegramMediaRef,
  TelegramMessageContextSessionRuntime,
} from "./bot-message-context.types.js";
import {
  buildGroupLabel,
  buildSenderLabel,
  buildSenderName,
  buildTelegramGroupFrom,
  buildTelegramParentPeer,
  describeReplyTarget,
  getTelegramTextParts,
  normalizeForwardedContext,
  resolveTelegramPrimaryMedia,
  telegramPrivateTopicRoute,
  type TelegramReplyTarget,
} from "./bot/helpers.js";
import { renderTelegramTextEntities } from "./bot/inbound-text-entities.js";
import { resolveTelegramDirectPeerId } from "./dm-session-key.js";
import { resolveTelegramGroupPromptSettings } from "./group-config-helpers.js";
import {
  isTelegramChatWindowPromptContext,
  selectTelegramGroupPromptContext,
  telegramPromptContextHistory,
} from "./group-history-window.js";
import type { TelegramReplyChainEntry } from "./message-cache-codec.js";
import { isTelegramMediaKind } from "./message-cache-persistence.js";
import { TELEGRAM_REPLY_CHAIN_MAX_DEPTH } from "./message-cache.js";
import { resolveTelegramPromptMediaPath } from "./prompt-media-path.js";
import { buildTelegramConversationId } from "./topic-conversation.js";
import { isAutomaticTelegramTopicName } from "./topic-name-cache.js";

type TelegramInboundContextPayload = BuiltChannelInboundEventContext & {
  From: string;
  To: string;
  ChatType: string;
  RawBody: string;
  ReplyToIsExternal?: boolean;
  ReplyToQuotePosition?: number;
  ReplyToQuoteEntities?: TelegramReplyTarget["quoteEntities"];
  ReplyToQuoteSourceText?: string;
  ReplyToQuoteSourceEntities?: TelegramReplyTarget["quoteSourceEntities"];
};

function replyTargetToChainEntry(
  replyTarget: TelegramReplyTarget,
  media?: TelegramMediaRef,
): TelegramReplyChainEntry {
  const { forwardedFrom } = replyTarget;
  return {
    ...(replyTarget.id ? { messageId: replyTarget.id } : {}),
    sender: replyTarget.sender,
    ...(replyTarget.senderId ? { senderId: replyTarget.senderId } : {}),
    ...(replyTarget.senderUsername ? { senderUsername: replyTarget.senderUsername } : {}),
    ...(replyTarget.body ? { body: replyTarget.body } : {}),
    ...(replyTarget.mediaType
      ? { mediaKind: replyTarget.mediaType, mediaType: replyTarget.mediaType }
      : {}),
    ...(media?.path
      ? {
          mediaPath: media.path,
          mediaKind: media.kind,
          ...(media.contentType ? { mediaType: media.contentType } : {}),
        }
      : {}),
    ...(replyTarget.kind === "quote" ? { isQuote: true } : {}),
    ...(forwardedFrom?.from ? { forwardedFrom: forwardedFrom.from } : {}),
    ...(forwardedFrom?.fromId ? { forwardedFromId: forwardedFrom.fromId } : {}),
    ...(forwardedFrom?.fromUsername ? { forwardedFromUsername: forwardedFrom.fromUsername } : {}),
    ...(forwardedFrom?.date ? { forwardedDate: forwardedFrom.date * 1000 } : {}),
  };
}

function formatTelegramForwardedMessageBody(params: {
  body: string;
  forwardedFrom?: string;
  forwardedDate?: number;
}): string {
  const forwardedAt = timestampMsToIsoString(params.forwardedDate);
  const forwardPrefix = params.forwardedFrom
    ? `[Forwarded from ${params.forwardedFrom}${forwardedAt ? ` at ${forwardedAt}` : ""}]`
    : undefined;
  return [forwardPrefix, params.body].filter(Boolean).join("\n");
}

function formatReplyChainEntry(entry: TelegramReplyChainEntry, index: number): string {
  const mediaPath = entry.mediaPath ? resolveTelegramPromptMediaPath(entry.mediaPath) : undefined;
  const labels = [
    `${index + 1}. ${entry.sender ?? "unknown sender"}`,
    entry.messageId ? `id:${entry.messageId}` : undefined,
    entry.replyToId ? `reply_to:${entry.replyToId}` : undefined,
    entry.timestamp ? timestampMsToIsoString(entry.timestamp) : undefined,
  ].filter(Boolean);
  const bodyLines = [
    formatTelegramForwardedMessageBody({
      body: entry.isQuote && entry.body ? `"${entry.body}"` : (entry.body ?? ""),
      forwardedFrom: entry.forwardedFrom,
      forwardedDate: entry.forwardedDate,
    }),
    entry.mediaKind || entry.mediaType
      ? formatMediaPlaceholderText([resolveReplyChainMediaType(entry)])
      : undefined,
    mediaPath ? `[media_path:${mediaPath}]` : undefined,
    entry.mediaRef ? `[media_ref:${entry.mediaRef}]` : undefined,
  ].filter(Boolean);
  return `[${labels.join(" ")}]\n${bodyLines.join("\n")}`;
}

function resolveReplyChainMediaType(entry: TelegramReplyChainEntry) {
  const mediaType = entry.mediaType;
  const nativeKind = isTelegramMediaKind(mediaType) ? mediaType : undefined;
  const kind = entry.mediaKind || nativeKind;
  return {
    ...(kind ? { kind } : {}),
    ...(mediaType && !nativeKind ? { contentType: mediaType } : {}),
  };
}

export async function buildTelegramInboundContextPayload(
  params: BuildTelegramInboundContextPayloadParams,
): Promise<{
  ctxPayload: TelegramInboundContextPayload;
  skillFilter: string[] | undefined;
  turn: {
    storePath: string;
    recordInboundSession: TelegramMessageContextSessionRuntime["recordInboundSession"];
    record: {
      updateLastRoute?: Parameters<
        TelegramMessageContextSessionRuntime["recordInboundSession"]
      >[0]["updateLastRoute"];
      onRecordError: (err: unknown) => void;
    };
  };
}> {
  const {
    cfg,
    primaryCtx,
    msg,
    allMedia,
    replyMedia,
    replyChain,
    resolveBufferedReplyMedia,
    promptContext,
    isGroup,
    isForum,
    chatId,
    senderId,
    senderUsername,
    resolvedThreadId,
    dmThreadId,
    dmThreadHasOwnSession,
    threadSpec,
    route,
    historyLimit,
    dmHistoryLimit,
    groupConfig,
    topicConfig,
    groupRequireMention,
    options,
    dmAllowFrom,
    effectiveGroupAllow,
    topicName,
    topicNameSource,
    sessionRuntime: sessionRuntimeOverride,
  } = params;
  const {
    rawBody,
    bodyText,
    historyKey = "",
    effectiveWasMentioned,
    inboundEventKind,
    mentionFacts,
    groupThread,
    commandSource,
    commandInterpretationSuppressed,
    nativeCommandBody,
    executableSource,
    stickerCacheHit,
    audioTranscribedMediaIndex,
    commandAuthorized,
    locationData,
    originatingTo: telegramTo,
  } = params.bodyResult;
  const messageTimestamp = msg.date ? msg.date * 1000 : undefined;
  const replyTarget = describeReplyTarget(msg);
  const bufferedMessages = options?.bufferedMessages ?? [];
  const hasMultiMessageBatch = bufferedMessages.length > 1;
  const shouldRenderBufferedBody = hasMultiMessageBatch && options?.ingressBuffer !== "text-batch";
  const forwardOrigin = shouldRenderBufferedBody ? null : normalizeForwardedContext(msg);
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg,
    channel: "telegram",
    accountId: route.accountId,
  });
  const shouldIncludeGroupSupplementalContext = (
    kind: "quote" | "forwarded",
    contextSenderId?: string,
  ): boolean => {
    if (!isGroup) {
      return true;
    }
    const senderAllowed = effectiveGroupAllow?.hasEntries
      ? isSenderIdAllowed(effectiveGroupAllow, contextSenderId, true)
      : true;
    return evaluateSupplementalContextVisibility({
      mode: contextVisibilityMode,
      kind,
      senderAllowed,
    }).include;
  };
  const resolveVisibleForwardOrigin = (origin: TelegramReplyTarget["forwardedFrom"] | null) =>
    origin && shouldIncludeGroupSupplementalContext("forwarded", origin.fromId)
      ? origin
      : undefined;
  const resolveVisibleReplyTarget = (
    target: TelegramReplyTarget | null,
  ): TelegramReplyTarget | null => {
    if (!target || !shouldIncludeGroupSupplementalContext("quote", target.senderId)) {
      return null;
    }
    return { ...target, forwardedFrom: resolveVisibleForwardOrigin(target.forwardedFrom) };
  };
  const visibleForwardOrigin = resolveVisibleForwardOrigin(forwardOrigin);
  const visibleReplyTarget = resolveVisibleReplyTarget(replyTarget);
  const visibleReplyTargetEntry = visibleReplyTarget
    ? replyTargetToChainEntry(
        visibleReplyTarget,
        replyChain.length === 0 ? replyMedia[0] : undefined,
      )
    : undefined;
  const inheritedReplyChain =
    replyChain.length > 0 ? replyChain : visibleReplyTargetEntry ? [visibleReplyTargetEntry] : [];
  const seenReplyMessageIds = new Set<string>();
  const rawReplyChain: TelegramReplyChainEntry[] = [];
  const appendReplyChainEntry = (entry: TelegramReplyChainEntry | undefined) => {
    if (!entry || rawReplyChain.length >= TELEGRAM_REPLY_CHAIN_MAX_DEPTH) {
      return undefined;
    }
    if (entry.messageId !== undefined) {
      if (seenReplyMessageIds.has(entry.messageId)) {
        return undefined;
      }
      seenReplyMessageIds.add(entry.messageId);
    }
    rawReplyChain.push(entry);
    return entry;
  };
  for (
    let index = bufferedMessages.length - 1;
    index >= 1 && rawReplyChain.length < TELEGRAM_REPLY_CHAIN_MAX_DEPTH;
    index -= 1
  ) {
    const bufferedMessage = bufferedMessages[index];
    if (!bufferedMessage) {
      continue;
    }
    const visible = resolveVisibleReplyTarget(describeReplyTarget(bufferedMessage));
    const entry = appendReplyChainEntry(visible ? replyTargetToChainEntry(visible) : undefined);
    if (entry && visible && resolveBufferedReplyMedia) {
      const media = await resolveBufferedReplyMedia(bufferedMessage);
      Object.assign(entry, replyTargetToChainEntry(visible, media));
    }
  }
  for (const entry of inheritedReplyChain) {
    if (rawReplyChain.length >= TELEGRAM_REPLY_CHAIN_MAX_DEPTH) {
      break;
    }
    appendReplyChainEntry(entry);
  }
  const visibleReplyChain = rawReplyChain.flatMap((entry) => {
    const selectedReplyEntry =
      entry.messageId !== undefined && entry.messageId === visibleReplyTargetEntry?.messageId
        ? visibleReplyTargetEntry
        : undefined;
    const visibleEntry = {
      ...entry,
      ...selectedReplyEntry,
      ...(entry.mediaPath ? { mediaKind: entry.mediaKind, mediaType: entry.mediaType } : {}),
      sender: entry.sender,
      senderId: entry.senderId,
      senderUsername: entry.senderUsername,
    };
    if (!shouldIncludeGroupSupplementalContext("quote", visibleEntry.senderId)) {
      return [];
    }
    const includeForwarded =
      visibleEntry.forwardedFrom &&
      shouldIncludeGroupSupplementalContext("forwarded", visibleEntry.forwardedFromId);
    if (!includeForwarded) {
      delete visibleEntry.forwardedFrom;
      delete visibleEntry.forwardedFromId;
      delete visibleEntry.forwardedFromUsername;
      delete visibleEntry.forwardedDate;
    }
    return [visibleEntry];
  });
  const bufferedBodySegments = shouldRenderBufferedBody
    ? bufferedMessages.flatMap((bufferedMessage) => {
        const bufferedMedia = resolveTelegramPrimaryMedia(bufferedMessage);
        const textParts = getTelegramTextParts(bufferedMessage);
        const segmentBody =
          renderTelegramTextEntities(textParts.text, textParts.entities) ||
          formatMediaPlaceholderText(bufferedMedia ? [{ kind: bufferedMedia.kind }] : []);
        if (!segmentBody) {
          return [];
        }
        const visibleBufferedForwardOrigin = resolveVisibleForwardOrigin(
          normalizeForwardedContext(bufferedMessage),
        );
        return [
          formatTelegramForwardedMessageBody({
            body: segmentBody,
            forwardedFrom: visibleBufferedForwardOrigin?.from,
            forwardedDate: visibleBufferedForwardOrigin?.date
              ? visibleBufferedForwardOrigin.date * 1000
              : undefined,
          }),
        ];
      })
    : undefined;
  const visibleBodyText = bufferedBodySegments?.length
    ? bufferedBodySegments.join("\n")
    : formatTelegramForwardedMessageBody({
        body: bodyText,
        forwardedFrom: visibleForwardOrigin?.from,
        forwardedDate: visibleForwardOrigin?.date ? visibleForwardOrigin.date * 1000 : undefined,
      });
  const unavailableMedia = allMedia.flatMap((media) =>
    media.unavailable ? [media.unavailable] : [],
  );
  const unavailableReason =
    allMedia.length > 1
      ? `${unavailableMedia.length} of ${allMedia.length} attachments could not be downloaded`
      : unavailableMedia[0]?.reason === "oversize"
        ? `file exceeds ${unavailableMedia[0].limit} limit`
        : "download failed";
  const appendMediaUnavailableNotice = (text: string) =>
    unavailableMedia.length > 0
      ? formatInboundMediaUnavailableText({
          body: text,
          notice: `[media unavailable: ${unavailableReason}]`,
        })
      : text;
  const replySuffix =
    visibleReplyChain.length > 0
      ? `\n\n[Reply chain - nearest first]\n${visibleReplyChain
          .map(formatReplyChainEntry)
          .join("\n")}\n[/Reply chain]`
      : "";
  const senderName = buildSenderName(msg);
  const conversationLabel = isGroup
    ? buildGroupLabel(msg, chatId, resolvedThreadId)
    : buildSenderLabel(msg, senderId || chatId);
  const sessionRuntime = sessionRuntimeOverride;
  const storePath = sessionRuntime.resolveStorePath(cfg.session?.store, {
    agentId: route.agentId,
  });
  const envelopeOptions = resolveEnvelopeFormatOptions(cfg);
  const scope = { storePath, sessionKey: route.sessionKey };
  const hasTopicAddress =
    params.dmTopicId != null ||
    (threadSpec.id != null && (isForum || threadSpec.scope === "direct-messages"));
  const threadOwnerId =
    hasTopicAddress && params.botApiEndpointId !== undefined
      ? telegramTopicOwnerId(threadSpec.scope, params.botApiEndpointId, params.botUserId)
      : undefined;
  const useSavedTitle = dmThreadHasOwnSession && !msg.forum_topic_edited?.name?.trim();
  const prior = useSavedTitle
    ? await sessionRuntime.getSessionEntryAsync({
        ...scope,
        readConsistency: "latest",
        threadTitleFor: telegramPrivateTopicRoute(
          route.accountId,
          chatId,
          threadSpec,
          threadOwnerId,
        ),
      })
    : undefined;
  // An accepted rename may have reached only the account's topic cache.
  // Recover the name and its source together without displacing a saved manual title.
  const recoverRename =
    topicName &&
    topicNameSource === "explicit" &&
    isAutomaticTelegramTopicName(prior?.topicName, prior?.topicNameSource);
  const privateLabel =
    prior?.topicName && !recoverRename
      ? { ThreadLabel: prior.topicName, ThreadLabelSource: prior.topicNameSource }
      : { ThreadLabel: topicName, ThreadLabelSource: topicNameSource };
  const previousTimestamp = useSavedTitle
    ? prior?.updatedAt
    : await sessionRuntime.readSessionUpdatedAtAsync(scope);
  const ambientTranscriptWatermarkKey =
    isGroup && historyKey
      ? sessionRuntime.resolveAmbientTranscriptWatermarkKey({
          channel: "telegram",
          accountId: route.accountId,
          conversationId: String(chatId),
          ...(resolvedThreadId !== undefined ? { threadId: resolvedThreadId } : {}),
        })
      : undefined;
  const ambientTranscriptWatermark = ambientTranscriptWatermarkKey
    ? await sessionRuntime.readAmbientTranscriptWatermarkAsync({
        storePath,
        sessionKey: route.sessionKey,
        key: ambientTranscriptWatermarkKey,
      })
    : undefined;
  const replaysPersistedSessionTurns =
    previousTimestamp !== undefined && visibleReplyChain.length === 0 && !visibleReplyTarget;
  const shouldSuppressPersistedDmChatWindowContext =
    !isGroup &&
    (dmThreadId == null || dmThreadHasOwnSession || params.dmTopicIsFork) &&
    replaysPersistedSessionTurns;
  const sessionTranscriptDeliveryOnly =
    shouldSuppressPersistedDmChatWindowContext || (isGroup && replaysPersistedSessionTurns);
  const baseVisiblePromptContext = shouldSuppressPersistedDmChatWindowContext
    ? promptContext.filter((entry) => !isTelegramChatWindowPromptContext(entry))
    : promptContext;
  const body = formatInboundEnvelope({
    channel: "Telegram",
    from: conversationLabel,
    timestamp: messageTimestamp,
    body: `${appendMediaUnavailableNotice(visibleBodyText)}${replySuffix}`,
    chatType: isGroup ? "group" : "direct",
    sender: {
      name: senderName,
      username: senderUsername || undefined,
      id: senderId || undefined,
    },
    previousTimestamp,
    envelope: envelopeOptions,
  });
  const commandBody = normalizeCommandBody(
    commandSource === "native"
      ? (nativeCommandBody ?? rawBody)
      : projectChannelCommandText(executableSource),
    {
      botUsername: normalizeOptionalLowercaseString(primaryCtx.me?.username),
      preserveArguments: true,
    },
  );

  const conversationKind = isGroup ? "group" : "direct";
  const visiblePromptContext = isGroup
    ? selectTelegramGroupPromptContext({
        promptContext: baseVisiblePromptContext,
        historyLimit,
        ambientWatermark: ambientTranscriptWatermark,
        includeBeforeSelf: inboundEventKind === "room_event",
      })
    : baseVisiblePromptContext;
  const groupHistoryPromptEntries = telegramPromptContextHistory(visiblePromptContext);

  const { skillFilter, groupSystemPrompt } = resolveTelegramGroupPromptSettings({
    groupConfig,
    topicConfig,
  });
  const replyHead = visibleReplyChain[0];
  const toInboundMedia = (media: TelegramMediaRef, index?: number) => ({
    ...(media.path ? { path: media.path, url: media.path } : {}),
    contentType: media.contentType,
    ...(media.fileName ? { fileName: media.fileName } : {}),
    kind: media.kind,
    transcribed: index !== undefined && audioTranscribedMediaIndex === index,
  });
  const currentMediaFacts = allMedia.map(toInboundMedia);
  const toReplyChainMediaFact = (entry: TelegramReplyChainEntry) =>
    entry.mediaPath || entry.mediaKind || entry.mediaType
      ? {
          ...(entry.mediaPath ? { path: entry.mediaPath, url: entry.mediaPath } : {}),
          ...resolveReplyChainMediaType(entry),
        }
      : undefined;
  const seenReplyMediaPaths = new Set<string>();
  const replyMediaFacts =
    visibleReplyChain.length > 0
      ? visibleReplyChain.flatMap((entry) => {
          const media = toReplyChainMediaFact(entry);
          if (!media || (media.path && seenReplyMediaPaths.has(media.path))) {
            return [];
          }
          if (media.path) {
            seenReplyMediaPaths.add(media.path);
          }
          return [media];
        })
      : visibleReplyTarget
        ? replyMedia.length > 0
          ? replyMedia.map((media) => toInboundMedia(media))
          : visibleReplyTarget.mediaType
            ? [{ kind: visibleReplyTarget.mediaType }]
            : []
        : [];
  const replyHeadMedia = replyHead ? toReplyChainMediaFact(replyHead) : undefined;
  const replyTargetMedia =
    replyHeadMedia ??
    (visibleReplyTarget?.mediaType ? { kind: visibleReplyTarget.mediaType } : undefined);
  const replyBody =
    replyHead?.body ??
    visibleReplyTarget?.body ??
    (replyTargetMedia ? formatMediaPlaceholderText([replyTargetMedia]) : undefined);
  const telegramFrom = isGroup ? buildTelegramGroupFrom(chatId, threadSpec) : `telegram:${chatId}`;
  const locationContext = locationData ? toLocationContext(locationData) : undefined;
  const telegramUpdate = primaryCtx.update;
  const providerUpdateKind = telegramUpdate
    ? (["edited_message", "message", "edited_channel_post", "channel_post"] as const).find(
        (kind) => kind in telegramUpdate,
      )
    : undefined;
  const inboundHistory =
    isGroup && historyKey && historyLimit > 0 && groupHistoryPromptEntries.length > 0
      ? groupHistoryPromptEntries
      : undefined;
  const messageId = options?.messageIdOverride ?? String(msg.message_id);
  const ingressContextBinding = Object.freeze({
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    messageId,
    inboundEventKind,
  });
  const channelIngress = options?.channelIngressResolvers
    ? await Promise.all(
        options.channelIngressResolvers.map((resolveChannelIngress) =>
          resolveChannelIngress(ingressContextBinding),
        ),
      )
    : undefined;
  const routePeerId =
    isGroup || params.dmTopicId != null
      ? buildTelegramConversationId({ chatId, thread: threadSpec })
      : resolveTelegramDirectPeerId({ chatId, senderId });
  const ctxPayload = await sessionRuntime.buildChannelInboundEventContext({
    channel: "telegram",
    channelIngress,
    resolveSupplementalMedia: true,
    accountId: route.accountId,
    messageId,
    timestamp: messageTimestamp,
    from: telegramFrom,
    sender: {
      ...(senderId ? { id: senderId } : {}),
      name: senderName,
      username: senderUsername || undefined,
      isBot: msg.from?.is_bot,
    },
    conversation: {
      avatar: params.conversationAvatar,
      kind: conversationKind,
      id: String(chatId),
      routePeer: { kind: conversationKind, id: routePeerId },
      label: conversationLabel,
      parentId: buildTelegramParentPeer({
        isGroup,
        resolvedThreadId: threadSpec.id,
        chatId,
      })?.id,
      threadId: threadSpec.id != null ? String(threadSpec.id) : undefined,
    },
    route: {
      ...route,
      routeSessionKey: route.sessionKey,
      mainSessionKey: route.mainSessionKey,
    },
    reply: {
      to: telegramTo,
      // Keep the delivery chat stable. Only native topics qualify the
      // origin consumed by delegated tools and the saved conversation.
      originatingTo: params.dmTopicId != null ? `telegram:${routePeerId}` : undefined,
      replyToId: replyHead?.messageId ?? visibleReplyTarget?.id,
      messageThreadId: threadSpec.id,
    },
    message: {
      inboundEventKind,
      body,
      rawBody,
      bodyForAgent: appendMediaUnavailableNotice(
        shouldRenderBufferedBody ? visibleBodyText : bodyText,
      ),
      commandBody,
      inboundHistory,
      sourceModality: msg.voice ? "voice" : undefined,
    },
    channelContext: {
      chat: {
        ...(params.dmTopicId != null
          ? { topicId: params.dmTopicId, botUserId: params.botUserId }
          : {}),
        ...(hasTopicAddress ? { botApiEndpointId: params.botApiEndpointId } : {}),
        commandSource: executableSource,
        commandInvocationText: normalizeCommandBody(nativeCommandBody ?? executableSource.text, {
          botUsername: normalizeOptionalLowercaseString(primaryCtx.me?.username),
          preserveArguments: true,
        }),
      },
    },
    sessionTranscript: {
      chatWindow: true,
      ...(sessionTranscriptDeliveryOnly ? { deliveryOnly: true } : {}),
      historyLimit: isGroup ? historyLimit : dmHistoryLimit,
      beforeTimestampMs: options?.receivedAtMs ?? messageTimestamp,
      minTimestampMs: options?.promptContextMinTimestampMs,
      senderLabels: { assistant: "OpenClaw", user: "User" },
    },
    access: {
      commands: { authorized: commandAuthorized },
      mentions: mentionFacts,
    },
    command:
      commandSource === "native" || commandSource === "text"
        ? {
            kind: commandSource === "native" ? "native" : "text-slash",
            authorized: commandAuthorized,
            body: commandBody,
          }
        : undefined,
    media: currentMediaFacts,
    supplemental: {
      quote:
        replyHead || visibleReplyTarget
          ? {
              id: replyHead?.messageId ?? visibleReplyTarget?.id,
              body: replyBody,
              sender: replyHead?.sender ?? visibleReplyTarget?.sender,
              senderAllowed: true,
              isQuote:
                replyHead?.isQuote ?? (visibleReplyTarget?.kind === "quote" ? true : undefined),
              media: replyMediaFacts,
            }
          : undefined,
      forwarded: visibleForwardOrigin
        ? {
            from: visibleForwardOrigin.from,
            fromType: visibleForwardOrigin.fromType,
            fromId: visibleForwardOrigin.fromId,
            date: visibleForwardOrigin.date ? visibleForwardOrigin.date * 1000 : undefined,
            senderAllowed: true,
          }
        : undefined,
      groupSystemPrompt: isGroup || (!isGroup && groupConfig) ? groupSystemPrompt : undefined,
      channelStructuredContext: visiblePromptContext.length > 0 ? visiblePromptContext : undefined,
    },
    contextVisibility: contextVisibilityMode,
    extra: {
      CommandInterpretationSuppressed: commandInterpretationSuppressed || undefined,
      GroupThread: groupThread,
      BotUsername: primaryCtx.me?.username ?? undefined,
      ConversationRouteThreadOwnerId:
        threadOwnerId ??
        (hasTopicAddress &&
        params.botApiEndpointId === "telegram" &&
        (threadSpec.scope === "forum" || threadSpec.scope === "direct-messages")
          ? null
          : undefined),
      AmbientTranscriptWatermarkKey: ambientTranscriptWatermarkKey,
      AmbientTranscriptBody: options?.ambientTranscriptBody,
      AmbientTranscriptMessageId: ambientTranscriptWatermarkKey
        ? (options?.messageIdOverride ?? String(msg.message_id))
        : undefined,
      AmbientTranscriptTimestampMs: ambientTranscriptWatermarkKey ? messageTimestamp : undefined,
      AmbientTranscriptPreviousMessageId: ambientTranscriptWatermark?.messageId,
      AmbientTranscriptPreviousTimestampMs: ambientTranscriptWatermark?.timestampMs,
      GroupSubject: isGroup ? (msg.chat.title ?? undefined) : undefined,
      GroupRequireMention: isGroup ? groupRequireMention : undefined,
      ReplyChain: visibleReplyChain.length > 0 ? visibleReplyChain : undefined,
      ReplyToIsExternal: visibleReplyTarget?.source === "external_reply" ? true : undefined,
      ReplyToQuoteText: visibleReplyTarget?.quoteText,
      ReplyToQuotePosition: visibleReplyTarget?.quotePosition,
      ReplyToQuoteEntities: visibleReplyTarget?.quoteEntities,
      ReplyToQuoteSourceText: visibleReplyTarget?.quoteSourceText,
      ReplyToQuoteSourceEntities: visibleReplyTarget?.quoteSourceEntities,
      ReplyToForwardedFrom: visibleReplyTarget?.forwardedFrom?.from,
      ReplyToForwardedFromType: visibleReplyTarget?.forwardedFrom?.fromType,
      ReplyToForwardedFromId: visibleReplyTarget?.forwardedFrom?.fromId,
      ReplyToForwardedFromUsername: visibleReplyTarget?.forwardedFrom?.fromUsername,
      ReplyToForwardedFromTitle: visibleReplyTarget?.forwardedFrom?.fromTitle,
      ReplyToForwardedDate: visibleReplyTarget?.forwardedFrom?.date
        ? visibleReplyTarget.forwardedFrom.date * 1000
        : undefined,
      ForwardedFromUsername: visibleForwardOrigin?.fromUsername,
      ForwardedFromTitle: visibleForwardOrigin?.fromTitle,
      ForwardedFromSignature: visibleForwardOrigin?.fromSignature,
      ForwardedFromChatType: visibleForwardOrigin?.fromChatType,
      ForwardedFromMessageId: visibleForwardOrigin?.fromMessageId,
      WasMentioned: isGroup ? effectiveWasMentioned : undefined,
      Sticker: allMedia[0]?.stickerMetadata,
      StickerMediaIncluded: allMedia[0]?.stickerMetadata ? currentMediaFacts.length > 0 : undefined,
      SkipStickerMediaUnderstanding: stickerCacheHit ? true : undefined,
      ...locationContext,
      ProviderUpdateId:
        typeof telegramUpdate?.update_id === "number"
          ? String(telegramUpdate.update_id)
          : undefined,
      ProviderUpdateKind: providerUpdateKind,
      ProviderMessageTimestamp: primaryCtx.message?.date
        ? primaryCtx.message.date * 1000
        : undefined,
      ProviderEditTimestamp: primaryCtx.message?.edit_date
        ? primaryCtx.message.edit_date * 1000
        : undefined,
      LocationLivePeriodSeconds: primaryCtx.message?.location?.live_period,
      IsForum: isForum,
      TopicName: isForum && topicName ? topicName : undefined,
      ...(!isGroup && threadSpec.scope === "dm" ? privateLabel : {}),
    },
  } satisfies BuildChannelInboundEventContextAsyncParams);

  const pinnedMainDmOwner = !isGroup
    ? sessionRuntime.resolvePinnedMainDmOwnerFromAllowlist({
        dmScope: cfg.session?.dmScope,
        allowFrom: dmAllowFrom,
        normalizeEntry: (entry) => normalizeAllowFrom([entry]).entries[0],
      })
    : null;
  const updateLastRouteSessionKey = sessionRuntime.resolveInboundLastRouteSessionKey({
    route,
    sessionKey: route.sessionKey,
  });
  const shouldPersistGroupLastRouteThread = isGroup && route.matchedBy !== "binding.channel";
  const updateLastRouteThreadId = isGroup
    ? shouldPersistGroupLastRouteThread && resolvedThreadId != null
      ? String(resolvedThreadId)
      : undefined
    : dmThreadId != null
      ? String(dmThreadId)
      : undefined;

  const updateLastRoute =
    !isGroup || updateLastRouteThreadId != null
      ? {
          sessionKey: updateLastRouteSessionKey,
          channel: "telegram" as const,
          to: telegramTo,
          accountId: route.accountId,
          threadId: updateLastRouteThreadId,
          mainDmOwnerPin:
            !isGroup &&
            updateLastRouteSessionKey === route.mainSessionKey &&
            pinnedMainDmOwner &&
            senderId
              ? {
                  ownerRecipient: pinnedMainDmOwner,
                  senderRecipient: senderId,
                  onSkip: (skipParams: { ownerRecipient: string; senderRecipient: string }) => {
                    logVerbose(
                      `telegram: skip main-session last route for ${skipParams.senderRecipient} (pinned owner ${skipParams.ownerRecipient})`,
                    );
                  },
                }
              : undefined,
        }
      : undefined;

  return {
    ctxPayload,
    skillFilter,
    turn: {
      storePath,
      recordInboundSession: sessionRuntime.recordInboundSession,
      record: {
        updateLastRoute,
        onRecordError: (err) => {
          logVerbose(`telegram: failed updating session meta: ${String(err)}`);
        },
      },
    },
  };
}
