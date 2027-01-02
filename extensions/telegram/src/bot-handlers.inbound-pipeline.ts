import type { Context } from "grammy";
import type { Message } from "grammy/types";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import {
  isAbortRequestText,
  isBtwRequestText,
} from "openclaw/plugin-sdk/command-primitives-runtime";
import type { TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatChannelMediaLimitExceeded } from "openclaw/plugin-sdk/media-store";
import { formatByteSize } from "openclaw/plugin-sdk/number-runtime";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { createSubsystemLogger, danger } from "openclaw/plugin-sdk/runtime-env";
import {
  getSessionEntryAsync,
  resolveSendPolicy,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { asFiniteNumber } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { buildTelegramInboundDebounceKey } from "./bot-handlers.debounce-key.js";
import type { TelegramHandlerAuthorization } from "./bot-handlers.inbound-authorization.js";
import {
  createTelegramInboundBuffers,
  type TelegramDebounceEntry,
  type TelegramInboundMediaHydration,
} from "./bot-handlers.inbound-buffer.js";
import {
  createTelegramInboundMedia,
  toTelegramInboundMediaRef,
} from "./bot-handlers.inbound-media.js";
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
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import {
  buildTelegramGroupPeerId,
  buildTelegramThreadParams,
  usesTelegramDmTopics,
  resolveTelegramForumFlag,
  resolveTelegramPrimaryMedia,
  withResolvedTelegramForumFlag,
  TelegramPairingStoreReadError,
} from "./bot/helpers.js";
import type { TelegramGetChat } from "./bot/types.js";
import {
  inspectTelegramConversationRouteAsync,
  resolveTelegramTargetSession,
} from "./conversation-route.js";
import { resolveTelegramCommandText } from "./ingress.js";
import { isTelegramLinkStart } from "./link-code.js";
import { emitTelegramLiveLocationMessageHook } from "./location-message-hook.js";
import { isTelegramClientRejection, isTelegramRateLimitError } from "./network-errors.js";
import { isTelegramControlLaneText } from "./sequential-key.js";
import { prepareTelegramAuthorizedIngress } from "./telegram-ingress-preparation.js";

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
  } = messageRuntime;
  const { authorizeInboundMessage, isTelegramAbortAuthorized } = authorizationRuntime;
  const { cancelPending, flushPending, inboundDebouncer, resolveTelegramDebounceLane } =
    createTelegramInboundBuffers({ params: handlerParams, message: messageRuntime });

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
    let normalizedMsg = isChannelPost
      ? normalizeChannelPostMessage(msg)
      : withResolvedTelegramForumFlag(msg, isForum);
    const botUserId = resolveBotUserId(ctx);
    if (!isChannelPost && normalizedMsg.from?.id != null && normalizedMsg.from.id === botUserId) {
      return { kind: "ignored" };
    }
    const chatId = normalizedMsg.chat.id;
    let syntheticContext = buildSyntheticContext(ctx, normalizedMsg);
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
        replyToDeniedCommand: true,
      });
      if (!gate.allowed) {
        if (gate.refusal) {
          const { text, context } = gate.refusal;
          const { cfg, threadSpec } = context;
          const { route, bindingMode } = await inspectTelegramConversationRouteAsync({
            cfg,
            accountId,
            chatId,
            isGroup,
            threadSpec,
            senderId,
            topicAgentId: context.topicConfig?.agentId,
          });
          const sessionKey = resolveTelegramTargetSession({
            cfg,
            route,
            bindingMode,
            chatId,
            isGroup,
            senderId,
          });
          const entry = await getSessionEntryAsync({
            agentId: route.agentId,
            storePath: resolveStorePath(cfg.session?.store, { agentId: route.agentId }),
            sessionKey,
          });
          if (
            resolveSendPolicy({
              cfg,
              entry,
              sessionKey,
              channel: "telegram",
              chatType: "group",
            }) === "deny"
          ) {
            return { kind: "ignored" };
          }
          await withTelegramApiErrorLogging({
            operation: "sendMessage",
            fn: () =>
              bot.api.sendMessage(chatId, text, buildTelegramThreadParams(threadSpec) ?? {}),
          }).catch((error: unknown) => {
            if (!isTelegramClientRejection(error) || isTelegramRateLimitError(error)) {
              throw error;
            }
          });
        }
        return { kind: "ignored" };
      }
      if (!isGroup && isTelegramLinkStart(normalizedMsg.text)) {
        return { kind: "ignored" };
      }
      const { effectiveDmAllow } = gate;
      const {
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
        botHasTopicsEnabled: usesTelegramDmTopics(normalizedMsg, syntheticContext.me),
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
      // Commands and albums keep their original payloads and native owners.
      // Only ordinary singleton messages consume the bound preparer.
      if (
        !isChannelPost &&
        !gate.context.commandAuthorizedByConfig &&
        !normalizedMsg.media_group_id &&
        !hasControlCommand(getTelegramTextParts(normalizedMsg).text, undefined, {
          botUsername: ctx.me?.username?.trim().toLowerCase(),
        }) &&
        (await prepareTelegramAuthorizedIngress(ctx.update))
      ) {
        // The factory changes only body/attachment fields on this same update.
        // Keep the native forum facts and rebuild the context before cache/media I/O.
        normalizedMsg = withResolvedTelegramForumFlag(ctx.message!, isForum);
        syntheticContext = buildSyntheticContext(ctx, normalizedMsg);
      }
      await recordMessageForReplyChain(normalizedMsg, gate.context.threadSpec, botUserId);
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
      const bypassTextBuffer =
        isTelegramControlLaneText({ rawText, botUsername }) ||
        isBtwRequestText(rawText, { botUsername });
      const abortControlAuthorized =
        isAbortControlMessage && senderId
          ? isTelegramAbortAuthorized({ chatId, isGroup, senderId, gate })
          : Promise.resolve(false);

      const cancelledQueuedCount = (await abortControlAuthorized)
        ? cancelPending({
            chatId,
            threadSpec,
            senderId,
            stopUpdateId: syntheticContext.update?.update_id,
          })
        : 0;

      const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
      const debounceSenderId =
        senderId || (normalizedMsg.from?.id != null ? String(normalizedMsg.from.id) : "");
      const debounceKey = debounceSenderId
        ? buildTelegramInboundDebounceKey({
            accountId,
            conversationKey,
            senderId: debounceSenderId,
          })
        : null;
      const waitForEarlierInput = async (earlier: Promise<unknown>) => {
        const lifecycle = getTelegramSpooledReplayLifecycle();
        const intervalMs = lifecycle?.deferredHeartbeatIntervalMs;
        const heartbeat =
          intervalMs === undefined
            ? undefined
            : setInterval(() => lifecycle?.onDeferredHeartbeat?.(), intervalMs);
        heartbeat?.unref();
        try {
          await earlier;
        } finally {
          clearInterval(heartbeat);
        }
      };
      if (normalizedMsg.media_group_id && debounceKey) {
        await waitForEarlierInput(flushPending(debounceKey));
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
        await waitForEarlierInput(pendingAlbums);
      }

      const mediaDisposition = await resolveUnaddressedGroupMediaDisposition(mediaInput);
      if (mediaDisposition === "skip") {
        releaseDispatchDedupeClaims(dispatchDedupeClaims);
        return { kind: "ignored" };
      }

      const nativeMedia = resolveTelegramPrimaryMedia(normalizedMsg);
      const hydrateMedia = async (
        mediaRuntime: TelegramMediaRuntime,
      ): Promise<TelegramInboundMediaHydration> => {
        let media: Awaited<ReturnType<typeof resolveMedia>> = null;
        let unavailable: TelegramMediaRef["unavailable"];
        const mediaLimit = mediaRuntime.resolveLimit();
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
        const allMedia: TelegramMediaRef[] = nativeMedia
          ? [
              media
                ? toTelegramInboundMediaRef(normalizedMsg, media)
                : { kind: nativeMedia.kind, unavailable },
            ]
          : [];
        return { kind: "ready", allMedia };
      };
      const debounceLane = resolveTelegramDebounceLane(normalizedMsg);
      const createDebounceEntry = (allMedia: TelegramMediaRef[]): TelegramDebounceEntry => ({
        commandContext,
        ctx: syntheticContext,
        msg: normalizedMsg,
        allMedia,
        storeAllowFrom,
        receivedAtMs: Date.now(),
        debounceKey: bypassTextBuffer ? null : debounceKey,
        debounceLane,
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
        debounceLane === "forward" &&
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
    let normalizedMsg = withResolvedTelegramForumFlag(msg, isForum);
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
      if (
        !isChannelPost &&
        !gate.context.commandAuthorizedByConfig &&
        !normalizedMsg.media_group_id &&
        !hasControlCommand(getTelegramTextParts(normalizedMsg).text, undefined, {
          botUsername: ctx.me?.username?.trim().toLowerCase(),
        }) &&
        (await prepareTelegramAuthorizedIngress(ctx.update))
      ) {
        normalizedMsg = withResolvedTelegramForumFlag(ctx.editedMessage!, isForum);
      }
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
    cancelPending,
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
