import { logInboundDrop, resolveInboundMentionDecision } from "openclaw/plugin-sdk/channel-inbound";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { buildInboundHistoryFromEntries } from "openclaw/plugin-sdk/reply-history";
import { isMatrixMediaSizeLimitError } from "../media-errors.js";
import { formatMatrixMessageText, resolveMatrixMessageAttachment } from "../media-text.js";
import { fetchMatrixPollSnapshot, type MatrixPollSnapshot } from "../poll-summary.js";
import { isPollStartType } from "../poll-types.js";
import { resolveMatrixThreadRootId } from "../relations.js";
import { resolveMatrixMonitorCommandAccess } from "./access-state.js";
import type { createMatrixEventContextResolver } from "./event-context.js";
import {
  isMatrixAudioMediaEnabled,
  resolveMatrixInboundMediaContent,
  resolveMatrixMentionPrecheckText,
  resolveMatrixPendingHistoryText,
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
  let pollSnapshotPromise: Promise<MatrixPollSnapshot | null> | null = null;
  const getPollSnapshot = async (): Promise<MatrixPollSnapshot | null> => {
    if (!isPollEvent) {
      return null;
    }
    pollSnapshotPromise ??= fetchMatrixPollSnapshot(client, roomId, event).catch((err: unknown) => {
      logVerboseMessage(
        `matrix: failed resolving poll snapshot room=${roomId} id=${event.event_id ?? "unknown"}: ${String(err)}`,
      );
      return null;
    });
    return await pollSnapshotPromise;
  };

  const pollUpdate = isPollEvent && !isPollStartType(eventType);
  const poll = pollUpdate ? await getPollSnapshot() : null;
  if (pollUpdate && !poll) {
    discardReservedHistorySlot();
    return undefined;
  }
  const threadRootId = poll
    ? resolveMatrixThreadRootId(poll.rootEvent.content)
    : access.threadRootId;
  const thread = poll
    ? resolveMatrixThreadRouting({
        isDirectMessage,
        threadReplies: handler.threadReplies,
        dmThreadReplies: handler.dmThreadReplies,
        messageId,
        threadRootId,
        canStartThread: false,
      })
    : access.thread;
  const historyThreadId = threadRootId ? thread.threadId : undefined;

  const mentionPrecheckText = resolveMatrixMentionPrecheckText({
    eventType,
    content,
    locationText: locationPayload?.text,
  });
  let mediaContent = resolveMatrixInboundMediaContent(content);
  const mediaUrl = mediaContent.url;
  const pendingHistoryText = resolveMatrixPendingHistoryText({
    mentionPrecheckText,
    content,
    mediaUrl,
  });
  const pendingHistoryPollText =
    !pendingHistoryText && isPollEvent && historyLimit > 0 ? (await getPollSnapshot())?.text : "";
  if (!mentionPrecheckText && !mediaUrl && !isPollEvent) {
    discardReservedHistorySlot();
    return undefined;
  }

  let preflightMedia: {
    path: string;
    contentType?: string;
    placeholder: string;
  } | null = null;
  let mediaDownloadFailed = false;
  let mediaSizeLimitExceeded = false;
  let preflightAudioTranscript: string | undefined;
  const downloadMedia = async (mxcUrl: string) => {
    try {
      return await downloadMatrixMedia({
        client,
        mxcUrl,
        contentType: mediaContent.contentType,
        sizeBytes: mediaContent.sizeBytes,
        maxBytes: mediaMaxBytes,
        file: mediaContent.file,
        originalFilename: mediaContent.originalFilename,
      });
    } catch (err) {
      mediaDownloadFailed = true;
      mediaSizeLimitExceeded = isMatrixMediaSizeLimitError(err);
      const errorText = formatErrorMessage(err);
      logVerboseMessage(
        `matrix: media download failed room=${roomId} id=${event.event_id ?? "unknown"} type=${content.msgtype} error=${errorText}`,
      );
      logger.warn("matrix media download failed", {
        roomId,
        eventId: event.event_id,
        msgtype: content.msgtype,
        encrypted: Boolean(mediaContent.file),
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
  const preflightAudioMediaUrl = mediaUrl?.startsWith("mxc://") ? mediaUrl : undefined;
  const shouldRunMatrixAudioPreflight =
    isMatrixAudioContent({
      msgtype: typeof content.msgtype === "string" ? content.msgtype : undefined,
      mimetype: mediaContent.contentType,
    }) &&
    isMatrixAudioMediaEnabled(cfg) &&
    preflightAudioMediaUrl !== undefined;
  if (
    shouldRunMatrixAudioPreflight &&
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
        reservedHistorySlot: reserved,
      },
    } as const;
  }
  if (shouldRunMatrixAudioPreflight) {
    preflightMedia = await downloadMedia(preflightAudioMediaUrl);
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
      : pendingHistoryText || pendingHistoryPollText;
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

  if (isPollEvent) {
    const pollSnapshot = await getPollSnapshot();
    if (!pollSnapshot) {
      discardReservedHistorySlot();
      return undefined;
    }
    content = {
      msgtype: "m.text",
      body: pollSnapshot.text,
    };
    mediaContent = resolveMatrixInboundMediaContent(content);
  }

  let media = preflightMedia;
  const finalMediaUrl = mediaContent.url;
  if (!media && !mediaDownloadFailed && finalMediaUrl?.startsWith("mxc://")) {
    media = await downloadMedia(finalMediaUrl);
  }

  const rawBody = locationPayload?.text ?? mediaContent.body;
  const filename = typeof content.filename === "string" ? content.filename : undefined;
  let audioCaption: string | undefined;
  let bodyText = rawBody;
  if (media) {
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
  } else if (mediaDownloadFailed && Boolean(finalMediaUrl)) {
    bodyText =
      formatMatrixMessageText({
        body: rawBody,
        filename,
        msgtype: content.msgtype,
        tooLarge: mediaSizeLimitExceeded,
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
    historyThreadId,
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
    media,
    preflightAudioTranscript,
    triggerSnapshot: preparedTrigger,
    threadContext,
  };
}

export type MatrixIngressContent = Exclude<
  Awaited<ReturnType<typeof resolveMatrixIngressContent>>,
  { deferredPrefix: unknown } | undefined
>;
