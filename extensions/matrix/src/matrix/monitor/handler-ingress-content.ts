import { logInboundDrop, resolveInboundMentionDecision } from "openclaw/plugin-sdk/channel-inbound";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { buildInboundHistoryFromEntries } from "openclaw/plugin-sdk/reply-history";
import { isMatrixMediaSizeLimitError } from "../media-errors.js";
import {
  formatMatrixGalleryText,
  formatMatrixMessageText,
  resolveMatrixMessageAttachment,
} from "../media-text.js";
import { fetchMatrixPollSnapshot, type MatrixPollSnapshot } from "../poll-summary.js";
import { resolveMatrixThreadRootId } from "../relations.js";
import { resolveMatrixMonitorCommandAccess } from "./access-state.js";
import type { createMatrixEventContextResolver } from "./event-context.js";
import {
  isMatrixAudioMediaEnabled,
  resolveMatrixInboundMediaContent,
  resolveMatrixMentionPrecheckText,
  resolveMatrixPendingHistoryText,
  resolveMatrixPreflightAudioItem,
  type MatrixInboundMediaItem,
} from "./handler-helpers.js";
import type {
  MatrixIngressAccessParams,
  MatrixIngressAccessResult,
} from "./handler-ingress-access.js";
import { loadAcpBindingRuntime, loadSessionBindingRuntime } from "./handler-runtime.js";
import type { MatrixHandlerRuntimeConfig } from "./handler-types.js";
import { downloadMatrixMedia } from "./media.js";
import { resolveMentions, stripMatrixMentionPrefix } from "./mentions.js";
import { isMatrixAudioContent, matrixPreflightAudio } from "./preflight-audio.js";
import { createRoomHistoryTracker, type HistoryEntry } from "./room-history.js";
import { resolveMatrixInboundRouteAsync } from "./route.js";
import { resolveMatrixThreadRouting } from "./threads.js";
import type { MatrixRawEvent } from "./types.js";

// Side by side, so a slow homeserver does not push a full gallery past the ingress stall timeout.
const MATRIX_MEDIA_DOWNLOAD_CONCURRENCY = 4;

type DownloadedMatrixMedia = Awaited<ReturnType<typeof downloadMatrixMedia>>;

export async function resolveMatrixIngressContent(config: {
  handler: MatrixHandlerRuntimeConfig;
  params: MatrixIngressAccessParams;
  access: MatrixIngressAccessResult;
  roomId: string;
  event: MatrixRawEvent;
  eventType: string;
  isPollEvent: boolean;
  eventTs?: number;
  senderId: string;
  roomHistoryTracker: ReturnType<typeof createRoomHistoryTracker>;
  resolveThreadContext: ReturnType<typeof createMatrixEventContextResolver>;
}) {
  const {
    handler,
    params: paramsLocal,
    access,
    roomId,
    event,
    eventType,
    isPollEvent,
    eventTs,
    senderId,
    roomHistoryTracker,
    resolveThreadContext,
  } = config;
  const {
    client,
    core,
    accountId,
    accountConfig,
    logger,
    logVerboseMessage,
    historyLimit,
    mediaMaxBytes,
    dmSessionScope,
    getMemberDisplayName,
  } = handler;

  const {
    cfg,
    content: accessContent,
    messageId,
    audioPreflightMode,
    isDirectMessage,
    isRoom,
    locationPayload,
    reservedHistorySlot,
    discardReservedHistorySlot,
    markReservedHistorySlotConsumed,
    roomConfig,
    allowBotsMode,
    isConfiguredBotSender,
    selfUserId,
    roomMatchMeta,
    getSenderName,
    accessState,
  } = access;
  const { resolveMessageIngress } = accessState;
  let content = accessContent;
  let pollSnapshot: MatrixPollSnapshot | null = null;
  if (isPollEvent) {
    pollSnapshot = await fetchMatrixPollSnapshot(client, roomId, event).catch((err: unknown) => {
      logVerboseMessage(
        `matrix: failed resolving poll snapshot room=${roomId} id=${event.event_id ?? "unknown"}: ${String(err)}`,
      );
      return null;
    });
    if (!pollSnapshot) {
      discardReservedHistorySlot();
      return undefined;
    }
  }
  const threadRootId = resolveMatrixThreadRootId(pollSnapshot?.rootEvent.content ?? content);
  const thread = resolveMatrixThreadRouting({
    isDirectMessage,
    threadReplies: handler.threadReplies,
    dmThreadReplies: handler.dmThreadReplies,
    messageId: pollSnapshot?.pollEventId ?? messageId,
    threadRootId,
  });
  const historyThreadId = threadRootId ? thread.threadId : undefined;

  const mentionPrecheckText = resolveMatrixMentionPrecheckText({
    eventType,
    content,
    locationText: locationPayload?.text,
  });
  let mediaContent = resolveMatrixInboundMediaContent(content);
  const pendingHistoryText = resolveMatrixPendingHistoryText({
    mentionPrecheckText,
    content,
    media: mediaContent,
  });
  if (!mentionPrecheckText && mediaContent.attachmentCount === 0 && !isPollEvent) {
    discardReservedHistorySlot();
    return undefined;
  }

  let preflightMedia: DownloadedMatrixMedia | null = null;
  let mediaDownloadFailures = 0;
  let mediaSizeLimitFailures = 0;
  let preflightAudioTranscript: string | undefined;
  const downloadMedia = async (item: MatrixInboundMediaItem, index: number) => {
    try {
      return await downloadMatrixMedia({
        client,
        mxcUrl: item.url,
        contentType: item.contentType,
        sizeBytes: item.sizeBytes,
        maxBytes: mediaMaxBytes,
        file: item.file,
        originalFilename: item.originalFilename,
      });
    } catch (err) {
      mediaDownloadFailures += 1;
      if (isMatrixMediaSizeLimitError(err)) {
        mediaSizeLimitFailures += 1;
      }
      const errorText = formatErrorMessage(err);
      logVerboseMessage(
        `matrix: media download failed room=${roomId} id=${event.event_id ?? "unknown"} type=${content.msgtype} item=${index} error=${errorText}`,
      );
      logger.warn("matrix media download failed", {
        roomId,
        eventId: event.event_id,
        msgtype: content.msgtype,
        itemIndex: index,
        encrypted: Boolean(item.file),
        error: errorText,
      });
      return null;
    }
  };

  const {
    route: _route,
    configuredBinding: _configuredBinding,
    runtimeBindingId: _runtimeBindingId,
  } = await resolveMatrixInboundRouteAsync({
    cfg,
    accountId,
    roomId,
    senderId,
    isDirectMessage,
    dmSessionScope,
    threadId: thread.threadId,
    resolveAgentRoute: core.channel.routing.resolveAgentRoute,
  });
  const hasExplicitSessionBinding = _configuredBinding !== null || _runtimeBindingId !== null;
  const preflightAudioItem = isMatrixAudioMediaEnabled(cfg)
    ? resolveMatrixPreflightAudioItem(content, mediaContent)
    : undefined;
  if (
    preflightAudioItem &&
    audioPreflightMode === "defer" &&
    isRoom &&
    historyLimit > 0 &&
    !reservedHistorySlot
  ) {
    const reserved = roomHistoryTracker.reservePending(
      _route.agentId,
      roomId,
      {
        sender: senderId,
        body: pendingHistoryText,
        timestamp: eventTs ?? undefined,
        messageId,
      },
      historyThreadId,
    );
    return {
      deferredPrefix: {
        ...paramsLocal,
        audioPreflightMode: "run" as const,
        reservedHistorySlot: { ...reserved, threadId: historyThreadId },
      },
    } as const;
  }
  if (preflightAudioItem) {
    preflightMedia = await downloadMedia(preflightAudioItem, 0);
    if (preflightMedia) {
      preflightAudioTranscript = await matrixPreflightAudio.resolve({
        request: {
          ctx: {
            media: [{ path: preflightMedia.path, contentType: preflightMedia.contentType }],
            Provider: "matrix",
            Surface: "matrix",
            OriginatingChannel: "matrix",
            OriginatingTo: `room:${roomId}`,
            AccountId: accountId,
            MessageThreadId: thread.threadId,
            ChatType: isDirectMessage ? "direct" : "channel",
            SessionKey: _route.sessionKey,
          },
          cfg,
        },
      });
    }
  }
  const agentMentionRegexes = core.channel.mentions.buildMentionRegexes(cfg, _route.agentId, {
    provider: "matrix",
    conversationId: roomId,
    providerPolicy: accountConfig?.mentionPatterns,
  });
  const selfDisplayName = content.formatted_body
    ? await getMemberDisplayName(roomId, selfUserId).catch(() => undefined)
    : undefined;
  const mentionPrecheckTextWithTranscript = preflightAudioTranscript
    ? [mentionPrecheckText, preflightAudioTranscript].filter(Boolean).join("\n").trim()
    : mentionPrecheckText;
  const { wasMentioned, hasExplicitMention } = resolveMentions({
    content,
    userId: selfUserId,
    displayName: selfDisplayName,
    text: mentionPrecheckTextWithTranscript,
    mentionRegexes: agentMentionRegexes,
  });
  if (isConfiguredBotSender && allowBotsMode === "mentions" && !isDirectMessage && !wasMentioned) {
    logVerboseMessage(
      `matrix: drop configured bot sender=${senderId} (allowBots=mentions, missing mention, ${roomMatchMeta})`,
    );
    discardReservedHistorySlot();
    return undefined;
  }
  const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
    cfg,
    surface: "matrix",
  });
  const commandCheckText = stripMatrixMentionPrefix({
    text: mentionPrecheckText,
    userId: selfUserId,
    displayName: selfDisplayName,
    mentionRegexes: agentMentionRegexes,
  });
  const hasControlCommandInMessage = core.channel.text.hasControlCommand(commandCheckText, cfg);
  const commandAccess = await resolveMatrixMonitorCommandAccess(accessState, {
    allowTextCommands,
    hasControlCommand: hasControlCommandInMessage,
  });
  const commandAuthorized = commandAccess.authorized;
  if (isRoom && commandAccess.shouldBlockControlCommand) {
    logInboundDrop({
      log: logVerboseMessage,
      channel: "matrix",
      reason: "control command (unauthorized)",
      target: senderId,
    });
    discardReservedHistorySlot();
    return undefined;
  }
  const configuredRequireMention = isRoom
    ? roomConfig?.autoReply === true
      ? false
      : roomConfig?.autoReply === false
        ? true
        : typeof roomConfig?.requireMention === "boolean"
          ? roomConfig?.requireMention
          : true
    : false;
  const requireMentionInBotThreads =
    roomConfig?.requireMentionInBotThreads ?? accountConfig?.requireMentionInBotThreads;
  const threadContext =
    isRoom && threadRootId && requireMentionInBotThreads !== undefined
      ? await resolveThreadContext({ roomId, eventId: threadRootId })
      : undefined;
  const { requireMention: shouldRequireMention } = resolveBotThreadMentionPolicy({
    isBotOwnedThread: threadContext?.senderId === selfUserId,
    requireMentionInBotThreads,
    requireMention: configuredRequireMention,
  });
  const mentionDecision = resolveInboundMentionDecision({
    facts: {
      canDetectMention: true,
      wasMentioned,
      hasAnyMention: hasExplicitMention,
    },
    policy: {
      isGroup: isRoom,
      requireMention: shouldRequireMention,
      allowTextCommands,
      hasControlCommand: hasControlCommandInMessage,
      commandAuthorized,
    },
  });
  const { effectiveWasMentioned, shouldBypassMention } = mentionDecision;
  const canDetectMention = agentMentionRegexes.length > 0 || hasExplicitMention;
  if (mentionDecision.shouldSkip) {
    const pendingHistoryBody = preflightAudioTranscript
      ? formatAudioTranscriptForAgent(preflightAudioTranscript)
      : pendingHistoryText || pollSnapshot?.text;
    if (historyLimit > 0 && pendingHistoryBody) {
      const pendingEntry: HistoryEntry = {
        sender: senderId,
        body: pendingHistoryBody,
        timestamp: eventTs ?? undefined,
        messageId,
      };
      if (reservedHistorySlot) {
        roomHistoryTracker.finalizePending(
          roomId,
          reservedHistorySlot,
          pendingEntry,
          historyThreadId,
        );
        markReservedHistorySlotConsumed();
      } else {
        roomHistoryTracker.recordPending(roomId, pendingEntry, historyThreadId);
      }
    }
    logger.info("skipping room message", { roomId, eventId: messageId, reason: "no-mention" });
    return undefined;
  }
  if (preflightAudioTranscript) {
    await matrixPreflightAudio.send({
      transcript: preflightAudioTranscript,
      cfg,
      accountId,
      originatingTo: `room:${roomId}`,
      messageThreadId: thread.threadId,
    });
  }

  if (pollSnapshot) {
    content = {
      msgtype: "m.text",
      body: pollSnapshot.text,
    };
    mediaContent = resolveMatrixInboundMediaContent(content);
  }

  const mediaList: DownloadedMatrixMedia[] = preflightMedia ? [preflightMedia] : [];
  if (!preflightAudioItem) {
    const { results } = await runTasksWithConcurrency({
      tasks: mediaContent.items.map((item, index) => () => downloadMedia(item, index)),
      limit: MATRIX_MEDIA_DOWNLOAD_CONCURRENCY,
    });
    mediaList.push(...results.filter((saved) => saved !== null));
  }

  const rawBody = locationPayload?.text ?? mediaContent.body;
  const filename = typeof content.filename === "string" ? content.filename : undefined;
  const media = mediaContent.isGallery ? undefined : mediaList[0];
  let audioCaption: string | undefined;
  let bodyText = rawBody;
  if (mediaContent.isGallery) {
    // Entries skipped at resolve time (no mxc url, unknown itemtype, over the cap)
    // count as unavailable.
    const unavailableCount = mediaContent.attachmentCount - mediaList.length;
    if (unavailableCount > 0 || !rawBody) {
      bodyText = formatMatrixGalleryText({
        caption: rawBody,
        attachmentCount: mediaContent.attachmentCount,
        unavailableCount,
        tooLarge: mediaSizeLimitFailures === unavailableCount,
      });
    }
  } else if (media) {
    const attachment = resolveMatrixMessageAttachment({
      body: rawBody,
      filename,
      msgtype: content.msgtype,
    });
    const mimetype =
      !media.contentType || media.contentType === "application/octet-stream"
        ? mimeTypeFromFilePath(media.path)
        : media.contentType;
    if (preflightMedia || isMatrixAudioContent({ msgtype: content.msgtype, mimetype })) {
      audioCaption = attachment?.caption ?? "";
    }
    bodyText =
      (attachment && (filename?.trim() || preflightMedia) ? attachment.caption : rawBody) ||
      media.placeholder;
  } else if (mediaDownloadFailures > 0) {
    bodyText =
      formatMatrixMessageText({
        body: rawBody,
        filename,
        msgtype: content.msgtype,
        tooLarge: mediaSizeLimitFailures > 0,
        unavailable: true,
      }) ?? "";
  }
  if (preflightAudioTranscript) {
    bodyText = [audioCaption, formatAudioTranscriptForAgent(preflightAudioTranscript)]
      .filter(Boolean)
      .join("\n");
  }
  if (!bodyText) {
    discardReservedHistorySlot();
    return undefined;
  }
  const commandBodyText = hasControlCommandInMessage ? commandCheckText : bodyText;
  const senderName = await getSenderName();
  if (_configuredBinding) {
    const { ensureConfiguredAcpBindingReady } = await loadAcpBindingRuntime();
    const ensured = await ensureConfiguredAcpBindingReady({
      cfg,
      configuredBinding: _configuredBinding,
    });
    if (!ensured.ok) {
      discardReservedHistorySlot();
      throw new Error(`Matrix configured ACP binding is unavailable: ${ensured.error}`);
    }
  }
  if (_runtimeBindingId) {
    const { getSessionBindingService } = await loadSessionBindingRuntime();
    await getSessionBindingService().touchAsync(_runtimeBindingId, eventTs ?? undefined, {
      channel: "matrix",
      accountId,
    });
  }
  const preparedTrigger =
    isRoom && historyLimit > 0
      ? roomHistoryTracker.prepareTrigger(
          _route.agentId,
          roomId,
          historyLimit,
          {
            sender: senderName,
            body: bodyText,
            timestamp: eventTs ?? undefined,
            messageId,
          },
          historyThreadId,
          reservedHistorySlot,
        )
      : undefined;
  if (reservedHistorySlot && preparedTrigger) {
    markReservedHistorySlotConsumed();
  }
  const inboundHistory = preparedTrigger
    ? buildInboundHistoryFromEntries({
        entries: preparedTrigger.history,
        limit: historyLimit,
      })
    : undefined;

  return {
    ...access,
    threadRootId,
    thread,
    resolveMessageIngress,
    route: _route,
    hasExplicitSessionBinding,
    shouldRequireMention,
    wasMentioned,
    effectiveWasMentioned,
    shouldBypassMention,
    canDetectMention,
    commandAuthorized,
    isControlCommand: allowTextCommands && hasControlCommandInMessage,
    inboundHistory,
    senderName,
    bodyText,
    rawBody: audioCaption ?? bodyText,
    commandBodyText,
    mediaList,
    preflightAudioTranscript,
    triggerSnapshot: preparedTrigger,
    threadContext,
  };
}

export type MatrixIngressContent = Exclude<
  Awaited<ReturnType<typeof resolveMatrixIngressContent>>,
  { deferredPrefix: unknown } | undefined
>;
