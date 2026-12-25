import type { Context } from "grammy";
import type { Message } from "grammy/types";
import {
  isAbortRequestText,
  isBtwRequestText,
} from "openclaw/plugin-sdk/command-primitives-runtime";
import type { TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatChannelMediaLimitExceeded } from "openclaw/plugin-sdk/media-store";
import { formatByteSize } from "openclaw/plugin-sdk/number-runtime";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { createSubsystemLogger, danger } from "openclaw/plugin-sdk/runtime-env";
import { asFiniteNumber, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import {
  buildTelegramInboundDebounceKey,
  buildTelegramOfflineBacklogDebounceKey,
} from "./bot-handlers.debounce-key.js";
import type { TelegramHandlerAuthorization } from "./bot-handlers.inbound-authorization.js";
import {
  createTelegramInboundBuffers,
  hasEligibleOfflineBacklogFollower,
  isTelegramBacklogCommandMessage,
  TELEGRAM_OFFLINE_BACKLOG_COALESCE_MIN_AGE_MS,
  type TelegramDebounceEntry,
  type TelegramDebounceLane,
  type TelegramInboundMediaHydration,
} from "./bot-handlers.inbound-buffer.js";
import { createTelegramInboundMedia } from "./bot-handlers.inbound-media.js";
import { isMediaSizeLimitError, TelegramBotApiFileTooLargeError } from "./bot-handlers.media.js";
import {
  buildSyntheticContext,
  promptContextBoundaryOptions,
} from "./bot-handlers.message-context.js";
import type {
  TelegramMediaRuntime,
  TelegramMessagePipeline,
} from "./bot-handlers.message-pipeline.js";
import type {
  RegisterTelegramHandlerParams,
  TelegramInboundDisposition,
  TelegramInboundPipeline,
} from "./bot-handlers.types.js";
import type { TelegramMediaRef } from "./bot-message-context.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayLifecycle,
  getTelegramUpdateReceivedAtMs,
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import {
  buildTelegramGroupPeerId,
  resolveTelegramBotHasTopicsEnabled,
  resolveTelegramForumFlag,
  resolveTelegramPrimaryMedia,
  withResolvedTelegramForumFlag,
  TelegramPairingStoreReadError,
} from "./bot/helpers.js";
import type { TelegramGetChat } from "./bot/types.js";
import { isTelegramForumTopicTitleUpdate } from "./forum-service-message.js";
import {
  resolveTelegramCommandIngressAuthorization,
  resolveTelegramCommandText,
} from "./ingress.js";
import { isTelegramLinkStart } from "./link-code.js";
import { emitTelegramLiveLocationMessageHook } from "./location-message-hook.js";
import { isTelegramControlLaneText } from "./sequential-key.js";
import { isTelegramSessionResetCommand } from "./telegram-ingress-supersede.js";

const mediaLog = createSubsystemLogger("telegram/media");

export function createTelegramInboundPipeline({
  params: handlerParams,
  message: messageRuntime,
  authorization: authorizationRuntime,
}: {
  params: RegisterTelegramHandlerParams;
  message: TelegramMessagePipeline;
  authorization: TelegramHandlerAuthorization;
}): TelegramInboundPipeline {
  const { accountId, bot, opts, runtime, shouldSkipUpdate } = handlerParams;
  const {
    resolveMediaRuntime,
    recordMessageResolvedMedia,
    releaseDispatchDedupeClaims,
    claimMessageDispatchDedupe,
    resolveTelegramSessionState,
    resolvePromptContextAmbientWatermark,
    recordMessageForReplyChain,
    markMediaHydrationFailed,
    clearMediaHydrationFailed,
  } = messageRuntime;
  const { authorizeInboundMessage } = authorizationRuntime;
  const {
    cancelPending,
    flushConversationPending,
    flushOfflineBacklog,
    hasBufferedOfflineBacklog,
    resolveDebounceMs,
    inboundDebouncer,
    resolveTelegramDebounceLane,
  } = createTelegramInboundBuffers({ params: handlerParams, message: messageRuntime });

  const {
    handleMediaGroup,
    pendingMediaGroups,
    resolveUnaddressedGroupMediaDisposition,
    sendMediaWarning,
  } = createTelegramInboundMedia({
    params: handlerParams,
    message: messageRuntime,
  });
  const getChat: TelegramGetChat = bot.api.getChat.bind(bot.api);
  const resolveForumFlag = (msg: Message, isGroup: boolean) =>
    resolveTelegramForumFlag({
      chatId: msg.chat.id,
      chatType: msg.chat.type,
      isGroup,
      isForum: msg.chat.is_forum,
      isTopicMessage: msg.is_topic_message,
      getChat,
    });
  const resolveBotUserId = (ctx: { me?: { id?: number } }): number => {
    const botUserId = ctx.me?.id ?? opts.botInfo?.id;
    if (botUserId == null) {
      throw new Error("Telegram bot identity is unavailable");
    }
    return botUserId;
  };
  const normalizeChannelPostMessage = (post: Message): Message => {
    const senderChat = post.sender_chat ?? post.chat;
    const syntheticFrom = {
      id: senderChat.id,
      is_bot: true as const,
      first_name: senderChat.title || "Channel",
      ...(senderChat.username !== undefined ? { username: senderChat.username } : {}),
    };
    return {
      ...post,
      from: post.from ?? syntheticFrom,
      chat: {
        ...post.chat,
        type: "supergroup" as const,
      },
    } as Message;
  };
  const handleMessage = async (
    ctx: Context,
    kind: "message" | "channel_post",
  ): Promise<TelegramInboundDisposition> => {
    const isChannelPost = kind === "channel_post";
    const msg = isChannelPost ? ctx.channelPost : ctx.message;
    if (!msg) {
      return { kind: "ignored" };
    }
    const isGroup = isChannelPost || msg.chat.type === "group" || msg.chat.type === "supergroup";
    const isForum = isChannelPost ? false : await resolveForumFlag(msg, isGroup);
    const normalizedMsg = isChannelPost
      ? normalizeChannelPostMessage(msg)
      : withResolvedTelegramForumFlag(msg, isForum);
    const botUserId = resolveBotUserId(ctx);
    if (!isChannelPost && normalizedMsg.from?.id != null && normalizedMsg.from.id === botUserId) {
      return { kind: "ignored" };
    }
    const chatId = normalizedMsg.chat.id;
    const syntheticContext = buildSyntheticContext(ctx, normalizedMsg);
    const senderId =
      isChannelPost && msg.sender_chat?.id != null
        ? String(msg.sender_chat.id)
        : msg.from?.id != null
          ? String(msg.from.id)
          : "";
    let dispatchDedupeClaims: ChannelReplayClaimHandle[] = [];
    try {
      if (shouldSkipUpdate(ctx)) {
        return { kind: "ignored" };
      }
      const gate = await authorizeInboundMessage({
        msg: normalizedMsg,
        chatId,
        isGroup,
        isForum,
        senderId,
        requireConfiguredGroup: isChannelPost,
        dmAccess: "challenge",
      });
      if (!gate.allowed || (!isGroup && isTelegramLinkStart(normalizedMsg.text))) {
        return { kind: "ignored" };
      }
      const { effectiveDmAllow } = gate;
      const {
        dmPolicy,
        resolvedThreadId,
        storeAllowFrom,
        groupConfig,
        topicConfig,
        effectiveGroupAllow,
        threadSpec,
      } = gate.context;

      const sessionState = await resolveTelegramSessionState({
        chatId,
        isGroup,
        threadSpec,
        botHasTopicsEnabled:
          (threadSpec.scope === "dm" &&
            (normalizedMsg.is_topic_message === true ||
              isTelegramForumTopicTitleUpdate(normalizedMsg))) ||
          resolveTelegramBotHasTopicsEnabled(syntheticContext.me),
        senderId,
        runtimeCfg: gate.context.cfg,
      });
      const promptContextMinTimestampMs = asFiniteNumber(
        sessionState.sessionEntry?.sessionStartedAt,
      );
      const promptContextAmbientWatermark = await resolvePromptContextAmbientWatermark({
        chatId,
        isGroup,
        resolvedThreadId,
        sessionKey: sessionState.sessionKey,
        storePath: sessionState.storePath,
      });

      const dispatchDedupe = await claimMessageDispatchDedupe(normalizedMsg, botUserId);
      if (!dispatchDedupe.process) {
        return { kind: "ignored" };
      }
      dispatchDedupeClaims = dispatchDedupe.claims;
      let recordedMessage = false;
      const ensureMessageRecorded = async () => {
        if (recordedMessage) {
          return;
        }
        recordedMessage = true;
        await recordMessageForReplyChain(normalizedMsg, gate.context.threadSpec, botUserId);
      };
      const commandContext = {
        agentId: sessionState.agentId,
        skillContext: {
          sessionKey: sessionState.sessionKey,
          storePath: sessionState.storePath,
          ...(sessionState.route ? { route: sessionState.route } : {}),
        },
      };
      const mediaInput = {
        commandContext,
        authorizationCfg: gate.context.cfg,
        ctx: syntheticContext,
        msg: normalizedMsg,
        chatId,
        isGroup,
        threadSpec,
        storeAllowFrom,
        senderId,
        effectiveGroupAllow,
        effectiveDmAllow,
        groupConfig: isGroup ? (groupConfig as TelegramGroupConfig | undefined) : undefined,
        topicConfig,
        dispatchDedupeClaims,
        ...promptContextBoundaryOptions(promptContextMinTimestampMs, promptContextAmbientWatermark),
      };
      const processingThreadId =
        threadSpec.scope === "forum" || threadSpec.scope === "direct-messages"
          ? threadSpec.id
          : undefined;

      const botUsername = syntheticContext.me?.username;
      // Forwarded text is someone else's: it never stops, steers or jumps the sender's queue.
      const messageText = normalizedMsg.forward_origin
        ? ""
        : resolveTelegramCommandText({
            msg: normalizedMsg,
            botUsername,
            nativeCommandNames: handlerParams.nativeCommandNames,
          });
      const isAbortControlMessage = isAbortRequestText(messageText, { botUsername });
      const rawText = normalizedMsg.forward_origin
        ? undefined
        : (normalizedMsg.text ?? normalizedMsg.caption);
      const isResetCommand = isTelegramSessionResetCommand(rawText ?? "", botUsername);
      const bypassTextBuffer =
        isTelegramControlLaneText({ rawText, botUsername }) ||
        isBtwRequestText(rawText, { botUsername });
      let controlCommandAuthorizedPromise: Promise<boolean> | undefined;
      const isControlCommandAuthorized = () => {
        if (!senderId) {
          return Promise.resolve(false);
        }
        return (controlCommandAuthorizedPromise ??= resolveTelegramCommandIngressAuthorization({
          accountId,
          cfg: gate.context.cfg,
          dmPolicy,
          isGroup,
          chatId,
          resolvedThreadId: processingThreadId,
          senderId,
          effectiveDmAllow,
          effectiveGroupAllow,
          eventKind: "message",
          allowTextCommands: true,
          hasControlCommand: true,
          modeWhenAccessGroupsOff: "allow",
          includeDmAllowForGroupCommands: false,
        }).then((authorization) => authorization.authorized));
      };

      const cancelledQueuedCount =
        isAbortControlMessage && (await isControlCommandAuthorized())
          ? cancelPending({ chatId, threadSpec, senderId })
          : 0;
      if (isResetCommand && (await isControlCommandAuthorized())) {
        await flushConversationPending({ chatId, threadSpec });
      }

      if (normalizedMsg.media_group_id != null) {
        await ensureMessageRecorded();
      }
      if (
        handleMediaGroup({
          ...mediaInput,
          channelIngressResolvers: [gate.resolveChannelIngress],
        })
      ) {
        return { kind: "buffered", buffer: "media-group" };
      }

      const pendingAlbums = !bypassTextBuffer && pendingMediaGroups(mediaInput);
      if (pendingAlbums) {
        const lifecycle = getTelegramSpooledReplayLifecycle();
        const intervalMs = lifecycle?.deferredHeartbeatIntervalMs;
        const heartbeat =
          intervalMs === undefined
            ? undefined
            : setInterval(() => lifecycle?.onDeferredHeartbeat?.(), intervalMs);
        heartbeat?.unref();
        try {
          await pendingAlbums;
        } finally {
          clearInterval(heartbeat);
        }
      }

      const mediaDisposition = await resolveUnaddressedGroupMediaDisposition(mediaInput);
      if (mediaDisposition === "skip") {
        if (!bypassTextBuffer && !isAbortControlMessage && !isResetCommand) {
          await ensureMessageRecorded();
        }
        releaseDispatchDedupeClaims(dispatchDedupeClaims);
        return { kind: "ignored" };
      }

      const nativeMedia = resolveTelegramPrimaryMedia(normalizedMsg);
      if (!nativeMedia) {
        await ensureMessageRecorded();
      }
      const hydrateMedia = async (
        mediaRuntime: TelegramMediaRuntime,
      ): Promise<TelegramInboundMediaHydration> => {
        let media: Awaited<ReturnType<typeof resolveMedia>> = null;
        let unavailable: TelegramMediaRef["unavailable"];
        const mediaLimit = mediaRuntime.resolveLimit();
        let fetchError: unknown;
        try {
          media = await resolveMedia({
            ctx: syntheticContext,
            maxBytes: mediaLimit.maxBytes,
            ...mediaRuntime,
          });
          if (mediaRuntime.abortSignal?.aborted) {
            return {
              kind: "retry",
              error:
                mediaRuntime.abortSignal.reason ??
                new Error("telegram media hydration owner aborted"),
            };
          }
          await ensureMessageRecorded();
          if (media) {
            await recordMessageResolvedMedia({
              msg: normalizedMsg,
              media,
              botUserId: syntheticContext.me?.id,
            });
          }
        } catch (mediaErr) {
          if (mediaRuntime.abortSignal?.aborted) {
            return { kind: "retry", error: mediaErr };
          }
          fetchError = mediaErr;
          await ensureMessageRecorded();
          if (isMediaSizeLimitError(mediaErr)) {
            const botApiRefusal =
              mediaErr instanceof TelegramBotApiFileTooLargeError ? mediaErr : undefined;
            const limit = formatByteSize(
              botApiRefusal
                ? Math.min(botApiRefusal.limitMb * 1024 * 1024, mediaLimit.maxBytes)
                : mediaLimit.maxBytes,
              {
                style: "legacy-binary",
                maxUnit: "mega",
                separator: "",
                fractionDigits: (value) => (Number.isInteger(value) ? 0 : 2),
              },
            );
            unavailable = { reason: "oversize", limit };
            if (!isChannelPost && mediaDisposition !== "silent-ingest") {
              await sendMediaWarning(
                mediaInput,
                botApiRefusal
                  ? `⚠️ ${botApiRefusal.message}${mediaLimit.maxBytes < botApiRefusal.limitMb * 1024 * 1024 ? `; the current limit is ${limit}` : ""}. Send a smaller file or share it another way.`
                  : `⚠️ File is ${formatChannelMediaLimitExceeded(mediaLimit)}.`,
              );
            }
            mediaLog.warn(
              `${isChannelPost ? "channel post media exceeds size limit" : "media exceeds size limit"}: ${String(mediaErr)}`,
              { chatId },
            );
          } else {
            mediaLog.warn(`media fetch failed: ${String(mediaErr)}`, { chatId });
            unavailable = { reason: "download-failed" };
            if (mediaDisposition !== "silent-ingest") {
              await sendMediaWarning(mediaInput, "⚠️ Failed to download media. Please try again.");
            }
          }
        }
        const sourceMessageId =
          typeof normalizedMsg.message_id === "number"
            ? String(normalizedMsg.message_id)
            : undefined;
        if (media) {
          clearMediaHydrationFailed?.({
            chatId,
            messageId: sourceMessageId,
            fileUniqueId: media.fileUniqueId ?? nativeMedia?.fileRef.file_unique_id,
          });
        } else if (unavailable) {
          markMediaHydrationFailed?.({
            chatId,
            messageId: sourceMessageId,
            fileUniqueId: nativeMedia?.fileRef.file_unique_id,
            error: fetchError,
          });
        } else if (nativeMedia) {
          markMediaHydrationFailed?.({
            chatId,
            messageId: sourceMessageId,
            fileUniqueId: nativeMedia.fileRef.file_unique_id,
            permanent: true,
          });
        }
        const allMedia: TelegramMediaRef[] = nativeMedia
          ? [
              media
                ? {
                    path: media.path,
                    contentType: media.contentType,
                    ...(media.fileName ? { fileName: media.fileName } : {}),
                    kind: media.kind,
                    fileUniqueId: media.fileUniqueId,
                    stickerMetadata: media.stickerMetadata,
                    ...(sourceMessageId ? { sourceMessageId } : {}),
                  }
                : {
                    kind: nativeMedia.kind,
                    unavailable,
                    ...(sourceMessageId ? { sourceMessageId } : {}),
                  },
            ]
          : [];
        return { kind: "ready", allMedia };
      };
      const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
      const isBufferBypassCommand = bypassTextBuffer || isAbortControlMessage || isResetCommand;
      const isBacklogCommand =
        isBufferBypassCommand || isTelegramBacklogCommandMessage(normalizedMsg, botUsername);
      if (
        isBacklogCommand &&
        !isAbortControlMessage &&
        !isResetCommand &&
        hasBufferedOfflineBacklog(conversationKey)
      ) {
        await flushOfflineBacklog({ chatId, threadSpec });
      }
      const spooledReceivedAtMs = getTelegramUpdateReceivedAtMs(syntheticContext.update);
      const msgDateMs =
        typeof normalizedMsg.date === "number" &&
        Number.isFinite(normalizedMsg.date) &&
        normalizedMsg.date > 0
          ? normalizedMsg.date * 1000
          : undefined;
      const isAgedOfflineReplay =
        isTelegramSpooledReplayUpdate(syntheticContext.update) &&
        spooledReceivedAtMs !== undefined &&
        msgDateMs !== undefined &&
        spooledReceivedAtMs - msgDateMs >= TELEGRAM_OFFLINE_BACKLOG_COALESCE_MIN_AGE_MS;
      let useOfflineBacklog = false;
      const allowsOfflineBacklog =
        resolveDebounceMs() > 0 && (isGroup || normalizedMsg.forward_origin == null);
      if (
        isAgedOfflineReplay &&
        !isBacklogCommand &&
        normalizedMsg.media_group_id == null &&
        allowsOfflineBacklog
      ) {
        if (hasBufferedOfflineBacklog(conversationKey)) {
          useOfflineBacklog = true;
        } else {
          const backlogRows = await getTelegramSpooledReplayLifecycle()?.readLaneBacklog?.();
          if (backlogRows && backlogRows.length > 0) {
            const updates = backlogRows.flatMap((row) =>
              isRecord(row.payload) && "update" in row.payload ? [row.payload.update] : [],
            );
            useOfflineBacklog = hasEligibleOfflineBacklogFollower({
              updates,
              chatId,
              botUsername,
            });
          }
        }
      }
      const debounceLane: TelegramDebounceLane = useOfflineBacklog
        ? "offline-backlog"
        : resolveTelegramDebounceLane(normalizedMsg);
      const debounceSenderId =
        senderId || (normalizedMsg.from?.id != null ? String(normalizedMsg.from.id) : "");
      const debounceKey =
        debounceLane === "offline-backlog"
          ? buildTelegramOfflineBacklogDebounceKey({ accountId, conversationKey })
          : debounceSenderId
            ? buildTelegramInboundDebounceKey({
                accountId,
                conversationKey,
                senderId: debounceSenderId,
              })
            : null;
      const createDebounceEntry = (allMedia: TelegramMediaRef[]): TelegramDebounceEntry => ({
        commandContext,
        ctx: syntheticContext,
        msg: normalizedMsg,
        allMedia,
        storeAllowFrom,
        receivedAtMs: Date.now(),
        debounceKey: isBufferBypassCommand ? null : debounceKey,
        debounceLane,
        senderId: debounceSenderId,
        botUsername,
        threadSpec,
        ...promptContextBoundaryOptions(promptContextMinTimestampMs, promptContextAmbientWatermark),
        dispatchDedupeClaims,
        channelIngressResolvers: [gate.resolveChannelIngress],
        ...(cancelledQueuedCount > 0 ? { cancelledQueuedCount } : {}),
      });
      let debounceEntry = createDebounceEntry([]);
      if (
        nativeMedia &&
        (debounceLane === "forward" || debounceLane === "offline-backlog") &&
        inboundDebouncer.shouldBuffer(debounceEntry)
      ) {
        debounceEntry.hydrateMedia = hydrateMedia;
      } else {
        using mediaRuntime = resolveMediaRuntime();
        const hydration = await hydrateMedia(mediaRuntime);
        if (hydration.kind === "retry") {
          recordTelegramMessageProcessingResult({
            kind: "failed-retryable",
            error: hydration.error,
          });
          releaseDispatchDedupeClaims(dispatchDedupeClaims, hydration.error);
          return { kind: "ignored" };
        }
        debounceEntry = createDebounceEntry(hydration.allMedia);
      }
      const shouldBufferDebounce = inboundDebouncer.shouldBuffer(debounceEntry);
      debounceEntry.spooledReplayParticipant =
        createTelegramSpooledReplayDeferredParticipant(
          `inbound-debounce:${debounceEntry.debounceKey}`,
        ) ?? undefined;
      await inboundDebouncer.enqueue(debounceEntry);
      return shouldBufferDebounce
        ? { kind: "buffered", buffer: "debounce" }
        : { kind: "processed" };
    } catch (err) {
      releaseDispatchDedupeClaims(dispatchDedupeClaims, err);
      const errorMessage = isChannelPost ? "channel_post handler failed" : "handler failed";
      runtime.error?.(danger(`${errorMessage}: ${String(err)}`));
      const spooledReplay = isTelegramSpooledReplayUpdate(syntheticContext.update);
      if (err instanceof TelegramPairingStoreReadError || spooledReplay) {
        recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: err });
        if (spooledReplay) {
          return { kind: "ignored" };
        }
        await withTelegramApiErrorLogging({
          operation: "sendMessage",
          runtime,
          fn: () =>
            bot.api.sendMessage(
              chatId,
              "⚠️ Couldn't process this message, please try again in a moment.",
              {
                reply_parameters: {
                  message_id: normalizedMsg.message_id,
                  allow_sending_without_reply: true,
                },
              },
            ),
        }).catch(() => {});
      }
      return { kind: "ignored" };
    }
  };

  const handleEditedMessage = async (
    ctx: Context,
    kind: "edited_message" | "edited_channel_post",
  ): Promise<TelegramInboundDisposition> => {
    const isChannelPost = kind === "edited_channel_post";
    const original = isChannelPost ? ctx.editedChannelPost : ctx.editedMessage;
    if (!original) {
      return { kind: "ignored" };
    }
    const msg = isChannelPost ? normalizeChannelPostMessage(original) : original;
    const botUserId = resolveBotUserId(ctx);
    const updateId = ctx.update?.update_id;
    if (shouldSkipUpdate(ctx)) {
      return { kind: "recorded" };
    }
    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    const isForum = await resolveForumFlag(msg, isGroup);
    const normalizedMsg = withResolvedTelegramForumFlag(msg, isForum);
    const gate = await authorizeInboundMessage({
      msg: normalizedMsg,
      chatId: normalizedMsg.chat.id,
      isGroup,
      isForum,
      senderId: normalizedMsg.from?.id != null ? String(normalizedMsg.from.id) : "",
      requireConfiguredGroup: isChannelPost,
      dmAccess: "silent",
    });
    if (gate.allowed) {
      await recordMessageForReplyChain(normalizedMsg, gate.context.threadSpec, botUserId, updateId);
      if (typeof updateId === "number") {
        emitTelegramLiveLocationMessageHook({
          accountId,
          msg: normalizedMsg,
          updateId,
          updateKind: kind,
          isForum,
        });
      }
    }
    return { kind: "recorded" };
  };

  return {
    handle: async (ctx) => {
      if (ctx.message) {
        return await handleMessage(ctx, "message");
      }
      if (ctx.editedMessage) {
        return await handleEditedMessage(ctx, "edited_message");
      }
      if (ctx.channelPost) {
        return await handleMessage(ctx, "channel_post");
      }
      if (ctx.editedChannelPost) {
        return await handleEditedMessage(ctx, "edited_channel_post");
      }
      return { kind: "ignored" };
    },
  };
}

export function registerTelegramInboundHandlers({
  bot,
  pipeline,
}: {
  bot: RegisterTelegramHandlerParams["bot"];
  pipeline: Pick<TelegramInboundPipeline, "handle">;
}): void {
  bot.on(["message", "edited_message", "channel_post", "edited_channel_post"], pipeline.handle);
}
