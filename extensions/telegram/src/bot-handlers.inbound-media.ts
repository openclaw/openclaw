import type { Message } from "grammy/types";
import { firstDefined } from "openclaw/plugin-sdk/allow-from";
import {
  buildMentionRegexes,
  type ChannelCommandSource,
  implicitMentionKindWhen,
  matchesMentionWithExplicit,
  resolveInboundMentionDecision,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import type {
  OpenClawConfig,
  TelegramGroupConfig,
  TelegramTopicConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { danger, logVerbose, warn } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTelegramAccountConfig } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import type { NormalizedAllowFrom } from "./bot-access.js";
import { hasInboundMedia } from "./bot-handlers.media.js";
import {
  latestPromptContextAmbientWatermark,
  latestPromptContextMinTimestampMs,
  promptContextBoundaryOptions,
} from "./bot-handlers.message-context.js";
import type { TelegramMessagePipeline } from "./bot-handlers.message-pipeline.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type {
  TelegramAmbientTranscriptWatermark,
  TelegramChannelIngressResolver,
} from "./bot-message-context.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  resolveTelegramSpooledReplayHeartbeatIntervalMs,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import {
  MEDIA_GROUP_MAX_HOLD_MS,
  MEDIA_GROUP_TIMEOUT_MS,
  type MediaGroupEntry,
} from "./bot-updates.js";
import type { TelegramMediaKind } from "./bot/body-helpers.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import {
  buildTelegramGroupPeerId,
  buildTelegramThreadParams,
  getTelegramTextParts,
  joinTelegramTextParts,
  hasBotMention,
  resolveTelegramPrimaryMedia,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import { isTelegramForumServiceMessage } from "./forum-service-message.js";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { resolveTelegramGroupIngestEnabled } from "./group-config-helpers.js";
import { resolveTelegramCommandIngressAuthorization } from "./ingress.js";

type MediaAuthorization = {
  authorizationCfg: OpenClawConfig;
  chatId: number;
  isGroup: boolean;
  threadSpec: TelegramThreadSpec;
  senderId: string;
  effectiveGroupAllow: NormalizedAllowFrom;
  effectiveDmAllow: NormalizedAllowFrom;
  groupConfig?: TelegramGroupConfig;
  topicConfig?: TelegramTopicConfig;
};

type TelegramMediaGroupInput = MediaAuthorization & {
  ctx: TelegramContext;
  msg: Message;
  storeAllowFrom: string[];
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  dispatchDedupeClaims: ChannelReplayClaimHandle[];
  channelIngressResolvers: readonly TelegramChannelIngressResolver[];
};

type BufferedMediaGroupEntry = MediaGroupEntry &
  Omit<TelegramMediaGroupInput, "ctx" | "msg"> & {
    spooledReplayParticipants: TelegramSpooledReplayDeferredParticipant[];
    collectionClosed: ReturnType<typeof createDeferred<"flush" | "cancel">>;
    detachMediaAbort?: () => void;
    heartbeatTimer?: ReturnType<typeof setInterval>;
    holdDeadlineMs: number;
  };

type TelegramGroupMediaDisposition = "process" | "skip" | "silent-ingest";

const ALBUM_MEDIA_NOUNS: Record<TelegramMediaKind, string> = {
  image: "images",
  video: "videos",
  audio: "audio",
  document: "files",
  sticker: "stickers",
};

function resolveAlbumMediaNoun(kinds: ReadonlySet<TelegramMediaKind>): string {
  if (kinds.size !== 1) {
    // Mixed albums use the generic noun, matching the agent-side download notice.
    return "attachments";
  }
  const [kind] = kinds;
  return kind ? ALBUM_MEDIA_NOUNS[kind] : "attachments";
}

export function createTelegramInboundMedia({
  params,
  message,
}: {
  params: Pick<
    RegisterTelegramHandlerParams,
    | "accountId"
    | "ownerAgentId"
    | "bot"
    | "opts"
    | "runtime"
    | "mediaMaxBytes"
    | "logger"
    | "resolveGroupActivation"
    | "resolveGroupRequireMention"
  >;
  message: TelegramMessagePipeline;
}) {
  const {
    accountId,
    ownerAgentId,
    bot,
    opts,
    runtime,
    mediaMaxBytes,
    logger,
    resolveGroupActivation,
    resolveGroupRequireMention,
  } = params;
  const {
    resolveMediaRuntime,
    recordMessageResolvedMedia,
    mergeDispatchDedupeClaims,
    releaseDispatchDedupeClaims,
    settleSpooledReplayParticipants,
    resolveTelegramSessionState,
    processMessageWithReplyChain,
  } = message;
  const timeoutMs =
    typeof opts.testTimings?.mediaGroupFlushMs === "number" &&
    Number.isFinite(opts.testTimings.mediaGroupFlushMs)
      ? Math.max(10, Math.floor(opts.testTimings.mediaGroupFlushMs))
      : MEDIA_GROUP_TIMEOUT_MS;
  const buffer = new Map<string, BufferedMediaGroupEntry>();
  const queue = new Map<string, Promise<void>>();
  const heads = new Map<string, BufferedMediaGroupEntry>();
  const conversationKeyFor = (input: Pick<TelegramMediaGroupInput, "chatId" | "threadSpec">) =>
    `media:${input.chatId}:${input.threadSpec.scope}:${input.threadSpec.id ?? "main"}`;
  const pendingMediaGroups = (input: Pick<TelegramMediaGroupInput, "chatId" | "threadSpec">) =>
    queue.get(conversationKeyFor(input));

  const resolveUnaddressedGroupMediaDisposition = async (
    authorization: MediaAuthorization & { ctx: TelegramContext; msg: Message },
  ): Promise<TelegramGroupMediaDisposition> => {
    const { ctx, msg, chatId, isGroup, senderId, threadSpec } = authorization;
    const resolvedThreadId =
      threadSpec.scope === "forum" || threadSpec.scope === "direct-messages"
        ? threadSpec.id
        : undefined;
    const textParts = getTelegramTextParts(msg);
    const documentMime = msg.document?.mime_type?.split(";")[0]?.trim().toLowerCase();
    const mayNeedDownload =
      !textParts.text.trim() &&
      Boolean(msg.audio ?? msg.voice ?? documentMime?.startsWith("audio/"));
    // Media-less messages have nothing to skip-download. They must reach the
    // canonical mention gate (bot-message-context.body), which records group
    // history, fires ingest hooks, and settles an explicit skipped result;
    // consuming them here tombstones the ingress row without any trace.
    if (!isGroup || !hasInboundMedia(msg) || mayNeedDownload) {
      return "process";
    }
    const sessionState = await resolveTelegramSessionState({
      chatId,
      isGroup,
      threadSpec,
      senderId,
      runtimeCfg: authorization.authorizationCfg,
    });
    const activationOverride = await resolveGroupActivation({
      sessionKey: sessionState.sessionKey,
      agentId: sessionState.agentId,
      cfg: authorization.authorizationCfg,
    });
    const configuredRequireMention = firstDefined(
      authorization.topicConfig?.requireMention,
      activationOverride,
      authorization.groupConfig?.requireMention,
      resolveGroupRequireMention(chatId, authorization.authorizationCfg),
    );
    const requireMentionInBotThreads = firstDefined(
      authorization.topicConfig?.requireMentionInBotThreads,
      authorization.groupConfig?.requireMentionInBotThreads,
    );
    let creatorUserId: number | undefined;
    if (
      threadSpec.scope === "forum" &&
      threadSpec.id !== undefined &&
      requireMentionInBotThreads !== undefined
    ) {
      const topicScope = resolveStorePath(authorization.authorizationCfg.session?.store, {
        agentId: ownerAgentId,
      });
      ({ creatorUserId } = await resolveTelegramForumTopicMetadata({
        msg,
        threadId: threadSpec.id,
        scope: topicScope,
      }));
    }
    const replyToBotMessage = ctx.me?.id != null && msg.reply_to_message?.from?.id === ctx.me.id;
    const { requireMention: threadRequireMention, implicitMentionKinds } =
      resolveBotThreadMentionPolicy({
        isBotOwnedThread: ctx.me?.id !== undefined && creatorUserId === ctx.me.id,
        requireMentionInBotThreads,
        requireMention: Boolean(configuredRequireMention),
        implicitMentionKinds: implicitMentionKindWhen(
          "reply_to_bot",
          replyToBotMessage && !isTelegramForumServiceMessage(msg.reply_to_message),
        ),
      });
    const requireMention =
      sessionState.bindingMode.kind === "plugin-owned-runtime" ? false : threadRequireMention;
    const botUsername = ctx.me?.username?.trim().toLowerCase();
    const hasControlCommandInMessage = hasControlCommand(
      textParts.text,
      authorization.authorizationCfg,
      { botUsername },
    );
    if (!requireMention && !hasControlCommandInMessage) {
      return "process";
    }
    const commandGate = await resolveTelegramCommandIngressAuthorization({
      accountId,
      cfg: authorization.authorizationCfg,
      dmPolicy: "pairing",
      isGroup,
      chatId,
      resolvedThreadId,
      senderId,
      effectiveDmAllow: authorization.effectiveDmAllow,
      effectiveGroupAllow: authorization.effectiveGroupAllow,
      eventKind: "message",
      allowTextCommands: true,
      hasControlCommand: hasControlCommandInMessage,
      modeWhenAccessGroupsOff: "allow",
      includeDmAllowForGroupCommands: false,
    });
    // Command authorization protects both singleton and album downloads;
    // requiring a mention must never determine whether unauthorized media is fetched.
    if (commandGate.shouldBlockControlCommand) {
      logger.info(
        { chatId, reason: "unauthorized-control-command" },
        "skipping group command media before download",
      );
      return "skip";
    }
    if (!requireMention) {
      return "process";
    }
    const mentionRegexes = buildMentionRegexes(
      authorization.authorizationCfg,
      sessionState.agentId,
      {
        provider: "telegram",
        conversationId: buildTelegramGroupPeerId(chatId, threadSpec),
        providerPolicy: resolveTelegramAccountConfig(authorization.authorizationCfg, accountId)
          ?.mentionPatterns,
      },
    );
    const hasAnyMention = textParts.entities.some((entity) => entity.type === "mention");
    const explicitlyMentioned = botUsername ? hasBotMention(msg, botUsername, ctx.me?.id) : false;
    const wasMentioned = matchesMentionWithExplicit({
      text: textParts.text,
      mentionRegexes,
      explicit: {
        hasAnyMention,
        isExplicitlyMentioned: explicitlyMentioned,
        canResolveExplicit: Boolean(botUsername),
      },
    });
    const decision = resolveInboundMentionDecision({
      facts: {
        canDetectMention: Boolean(botUsername) || mentionRegexes.length > 0,
        wasMentioned,
        hasAnyMention,
        implicitMentionKinds,
      },
      policy: {
        isGroup,
        requireMention: true,
        allowTextCommands: true,
        hasControlCommand: hasControlCommandInMessage,
        commandAuthorized: commandGate.authorized,
      },
    });
    if (decision.shouldSkip) {
      if (
        resolveTelegramGroupIngestEnabled({
          cfg: authorization.authorizationCfg,
          chatId,
          accountId,
          topicConfig: authorization.topicConfig,
        })
      ) {
        return "silent-ingest";
      }
      logger.info({ chatId, reason: "no-mention" }, "skipping group media before download");
      return "skip";
    }
    return "process";
  };

  const sendMediaWarning = (
    warning: Pick<TelegramMediaGroupInput, "chatId" | "threadSpec" | "msg">,
    text: string,
  ) =>
    withTelegramApiErrorLogging({
      operation: "sendMessage",
      runtime,
      fn: () =>
        bot.api.sendMessage(warning.chatId, text, {
          ...buildTelegramThreadParams(warning.threadSpec),
          reply_parameters: {
            message_id: warning.msg.message_id,
            allow_sending_without_reply: true,
          },
        }),
    }).catch(() => {});

  const processMediaGroup = async (entry: BufferedMediaGroupEntry) => {
    try {
      const finalIngressMessageId = entry.messages.at(-1)?.msg.message_id;
      entry.messages.sort((a, b) => a.msg.message_id - b.msg.message_id);
      let primary =
        entry.messages.find((item) => item.msg.caption || item.msg.text) ?? entry.messages[0];
      if (!primary) {
        releaseDispatchDedupeClaims(entry.dispatchDedupeClaims);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }
      const captionParts = entry.messages
        .map(({ msg }) => msg)
        .filter((msg) => getTelegramTextParts(msg).text.trim());
      let preparedCommandSource: ChannelCommandSource | undefined;
      if (captionParts.length > 1) {
        const botUsername = primary.ctx.me?.username;
        const commandCaptionIndex = captionParts.findIndex((msg) =>
          hasControlCommand(getTelegramTextParts(msg).text, entry.authorizationCfg, {
            botUsername,
          }),
        );
        if (commandCaptionIndex > 0) {
          // Command detection is prefix-based in both ingress and canonical message processing.
          const [commandCaption] = captionParts.splice(commandCaptionIndex, 1);
          if (commandCaption) {
            captionParts.unshift(commandCaption);
          }
        }
        const {
          text: caption,
          entities: captionEntities,
          commandSource,
        } = joinTelegramTextParts(captionParts, "\n");
        preparedCommandSource = commandSource;
        const combinedMessage = {
          ...primary.msg,
          text: undefined,
          entities: undefined,
          caption,
          caption_entities: captionEntities.length ? captionEntities : undefined,
        } as Message;
        // Keep grammY context methods/getters while exposing the complete album to every owner.
        const combinedContext = Object.create(primary.ctx) as TelegramContext;
        Object.defineProperty(combinedContext, "message", {
          value: combinedMessage,
          enumerable: true,
        });
        primary = { ctx: combinedContext, msg: combinedMessage };
      }
      const mediaDisposition = await resolveUnaddressedGroupMediaDisposition({
        ...entry,
        ...primary,
      });
      if (mediaDisposition === "skip") {
        releaseDispatchDedupeClaims(entry.dispatchDedupeClaims);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }
      const allMedia: TelegramMediaRef[] = [];
      const selection = new Map<string, "include" | "exclude">();
      const mediaRuntime = resolveMediaRuntime(
        ...entry.spooledReplayParticipants.map((participant) => participant.abortSignal),
      );
      let skippedCount = 0;
      const albumMediaKinds = new Set<TelegramMediaKind>();
      for (const { ctx, msg } of entry.messages) {
        const sourceMessageId = String(msg.message_id);
        const nativeKind = resolveTelegramPrimaryMedia(msg)?.kind ?? "document";
        albumMediaKinds.add(nativeKind);
        let media;
        try {
          media = await resolveMedia({ ctx, maxBytes: mediaMaxBytes, ...mediaRuntime });
        } catch (error) {
          // Only the album's owner leaving replays it. A failed attachment must not
          // hide the rest of the album or hold the chat behind it.
          if (mediaRuntime.abortSignal?.aborted) {
            throw error;
          }
          runtime.log?.(
            warn(`media group: skipping ${nativeKind} that failed to fetch: ${String(error)}`),
          );
        }
        if (media) {
          await recordMessageResolvedMedia({ msg, media, botUserId: ctx.me?.id });
          allMedia.push({
            path: media.path,
            contentType: media.contentType,
            ...(media.fileName ? { fileName: media.fileName } : {}),
            kind: media.kind,
            fileUniqueId: media.fileUniqueId,
            stickerMetadata: media.stickerMetadata,
            sourceMessageId,
          });
          selection.set(sourceMessageId, "include");
        } else {
          allMedia.push({
            kind: nativeKind,
            sourceMessageId,
            unavailable: { reason: "download-failed" },
          });
          selection.set(sourceMessageId, "exclude");
          skippedCount++;
        }
      }
      if (skippedCount > 0 && mediaDisposition !== "silent-ingest") {
        const verb = skippedCount === 1 ? "was" : "were";
        await sendMediaWarning(
          { ...entry, ...primary, chatId: primary.msg.chat.id },
          `⚠️ Received ${allMedia.length - skippedCount} of ${entry.messages.length} ${resolveAlbumMediaNoun(albumMediaKinds)} — ${skippedCount} could not be fetched and ${verb} skipped.`,
        );
      }
      const result = await processMessageWithReplyChain({
        ctx: primary.ctx,
        msg: primary.msg,
        allMedia,
        promptContextMessageSelection: selection,
        storeAllowFrom: entry.storeAllowFrom,
        options: {
          threadSpec: entry.threadSpec,
          preparedCommandSource,
          ...(finalIngressMessageId != null
            ? { messageIdOverride: String(finalIngressMessageId) }
            : {}),
          ...promptContextBoundaryOptions(
            entry.promptContextMinTimestampMs,
            entry.promptContextAmbientWatermark,
          ),
          ...(entry.spooledReplayParticipants.length > 0 ? { spooledReplay: true } : {}),
          channelIngressResolvers: entry.channelIngressResolvers,
        },
        dispatchDedupeClaims: entry.dispatchDedupeClaims,
        spooledReplayParticipants: entry.spooledReplayParticipants,
      });
      settleSpooledReplayParticipants(entry.spooledReplayParticipants, result);
    } catch (error) {
      releaseDispatchDedupeClaims(entry.dispatchDedupeClaims, error);
      settleSpooledReplayParticipants(entry.spooledReplayParticipants, {
        kind: "failed-retryable",
        error,
      });
      runtime.error?.(danger(`media group handler failed: ${String(error)}`));
    }
  };
  const renewWaitingEntry = (key: string, entry: BufferedMediaGroupEntry) => {
    if (heads.get(key) === entry) {
      return;
    }
    const participants = entry.spooledReplayParticipants;
    const heartbeat = () => {
      // Only a live predecessor can renew followers; the head must prove its own progress.
      if (
        heads.get(key)?.spooledReplayParticipants.some((participant) => !participant.isSettled())
      ) {
        for (const participant of participants) {
          participant.heartbeat();
        }
      }
    };
    heartbeat();
    const intervalMs = resolveTelegramSpooledReplayHeartbeatIntervalMs(participants);
    // Members share the drain cadence; each tick includes members appended after reservation.
    if (
      entry.heartbeatTimer === undefined &&
      intervalMs !== undefined &&
      participants.some((participant) => !participant.isSettled())
    ) {
      entry.heartbeatTimer = setInterval(heartbeat, intervalMs);
      entry.heartbeatTimer.unref();
    }
  };
  const queueEntry = (key: string, entry: BufferedMediaGroupEntry) => {
    const participants = entry.spooledReplayParticipants;
    const claimsSettled = entry.collectionClosed.promise.then(() =>
      Promise.all(participants.map((participant) => participant.task)),
    );
    const stopHeartbeat = () => clearInterval(entry.heartbeatTimer);
    renewWaitingEntry(key, entry);
    void claimsSettled.then(stopHeartbeat);
    void enqueueKeyedTask({
      tails: queue,
      key,
      task: async () => {
        stopHeartbeat();
        heads.set(key, entry);
        try {
          if ((await entry.collectionClosed.promise) === "cancel") {
            return;
          }
          const processing = processMediaGroup(entry).catch(() => undefined);
          // Released claims advance the queue even if a download ignores cancellation.
          await (participants.length > 0 ? Promise.race([processing, claimsSettled]) : processing);
        } finally {
          heads.delete(key);
        }
      },
    });
  };

  const removeCollection = (key: string, entry: BufferedMediaGroupEntry) => {
    clearTimeout(entry.timer);
    buffer.delete(key);
    entry.detachMediaAbort?.();
  };

  const cancelCollection = (key: string, entry: BufferedMediaGroupEntry, signal: AbortSignal) => {
    if (buffer.get(key) !== entry) {
      return;
    }
    removeCollection(key, entry);
    const error =
      signal.reason ?? new DOMException("Telegram album collection aborted", "AbortError");
    releaseDispatchDedupeClaims(entry.dispatchDedupeClaims, error);
    settleSpooledReplayParticipants(entry.spooledReplayParticipants, {
      kind: "failed-retryable",
      error,
    });
    entry.collectionClosed.resolve("cancel");
  };

  const settleMediaGroup = (key: string, entry: BufferedMediaGroupEntry): void | Promise<void> => {
    if (buffer.get(key) !== entry) {
      return;
    }
    const flush = () => {
      removeCollection(key, entry);
      entry.collectionClosed.resolve("flush");
    };
    const participant = entry.spooledReplayParticipants.at(-1);
    if (performance.now() >= entry.holdDeadlineMs || !participant) {
      flush();
      return;
    }
    const messageCount = entry.messages.length;
    // A stalled backlog read must not extend the album's fixed hold deadline.
    entry.timer = setTimeout(
      () => {
        if (buffer.get(key) === entry && entry.messages.length === messageCount) {
          flush();
        }
      },
      Math.max(0, entry.holdDeadlineMs - performance.now()),
    );
    const settle = (hold: boolean) => {
      // A member that joined during the read already owns a fresh quiet timer.
      if (buffer.get(key) !== entry || entry.messages.length !== messageCount) {
        return;
      }
      if (hold && performance.now() < entry.holdDeadlineMs) {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(
          () => {
            void settleMediaGroup(key, entry);
          },
          Math.min(timeoutMs, Math.max(0, entry.holdDeadlineMs - performance.now())),
        );
      } else {
        flush();
      }
    };
    return participant.readLaneBacklogUpdates().then(
      (updates) =>
        settle(
          updates.some((update) => {
            const msg = isRecord(update) ? (update.message ?? update.channel_post) : undefined;
            return (
              isRecord(msg) &&
              msg.media_group_id === entry.messages[0]?.msg.media_group_id &&
              isRecord(msg.chat) &&
              msg.chat.id === entry.chatId
            );
          }),
        ),
      (error: unknown) => {
        logVerbose(`telegram: media group backlog read failed: ${String(error)}`);
        settle(false);
      },
    );
  };

  const cancelWhenUnowned = (
    key: string,
    entry: BufferedMediaGroupEntry,
    participant: TelegramSpooledReplayDeferredParticipant | null,
  ) => {
    void participant?.task.then(() => {
      const owners = entry.spooledReplayParticipants;
      if (
        !participant.abortSignal.aborted ||
        owners.length === 0 ||
        owners.some((owner) => !owner.isSettled())
      ) {
        return;
      }
      cancelCollection(key, entry, participant.abortSignal);
    });
  };

  const handleMediaGroup = (input: TelegramMediaGroupInput): boolean => {
    const mediaGroupId = input.msg.media_group_id;
    if (!mediaGroupId) {
      return false;
    }
    const conversationKey = conversationKeyFor(input);
    const key = `${conversationKey}:${mediaGroupId}`;
    const existing = buffer.get(key);
    const participant = createTelegramSpooledReplayDeferredParticipant(
      `media-group:${key}:${input.msg.message_id}`,
    );
    if (existing) {
      if (participant) {
        existing.spooledReplayParticipants.push(participant);
        renewWaitingEntry(conversationKey, existing);
      }
      clearTimeout(existing.timer);
      existing.messages.push({ msg: input.msg, ctx: input.ctx });
      existing.promptContextMinTimestampMs = latestPromptContextMinTimestampMs(
        existing.promptContextMinTimestampMs,
        input.promptContextMinTimestampMs,
      );
      existing.promptContextAmbientWatermark = latestPromptContextAmbientWatermark(
        existing.promptContextAmbientWatermark,
        input.promptContextAmbientWatermark,
      );
      existing.dispatchDedupeClaims = mergeDispatchDedupeClaims(
        existing.dispatchDedupeClaims,
        input.dispatchDedupeClaims,
      );
      // An album can span separately authorized updates; preserve each exact resolver once.
      existing.channelIngressResolvers = [
        ...existing.channelIngressResolvers,
        ...input.channelIngressResolvers,
      ];
      existing.timer = setTimeout(() => {
        void settleMediaGroup(key, existing);
      }, timeoutMs);
      cancelWhenUnowned(key, existing, participant);
      return true;
    }
    const entry: BufferedMediaGroupEntry = {
      ...input,
      messages: [{ msg: input.msg, ctx: input.ctx }],
      spooledReplayParticipants: participant ? [participant] : [],
      collectionClosed: createDeferred<"flush" | "cancel">(),
      holdDeadlineMs: performance.now() + MEDIA_GROUP_MAX_HOLD_MS,
      ...promptContextBoundaryOptions(
        input.promptContextMinTimestampMs,
        input.promptContextAmbientWatermark,
      ),
      timer: setTimeout(() => {
        void settleMediaGroup(key, entry);
      }, timeoutMs),
    };
    buffer.set(key, entry);
    const { mediaAbortSignal } = opts;
    if (mediaAbortSignal) {
      const onAbort = () => cancelCollection(key, entry, mediaAbortSignal);
      if (mediaAbortSignal.aborted) {
        onAbort();
        return true;
      }
      mediaAbortSignal.addEventListener("abort", onAbort, { once: true });
      entry.detachMediaAbort = () => mediaAbortSignal.removeEventListener("abort", onAbort);
    }
    cancelWhenUnowned(key, entry, participant);
    queueEntry(conversationKey, entry);
    return true;
  };

  return {
    handleMediaGroup,
    pendingMediaGroups,
    resolveUnaddressedGroupMediaDisposition,
    sendMediaWarning,
  };
}
