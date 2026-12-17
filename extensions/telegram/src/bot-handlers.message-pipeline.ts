import type { Message } from "grammy/types";
import { firstDefined, isSenderIdAllowed } from "openclaw/plugin-sdk/allow-from";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import { kindFromMime } from "openclaw/plugin-sdk/media-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import {
  createRuntimeConfigReader,
  readRuntimeConfig as getRuntimeConfig,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createSubsystemLogger, danger } from "openclaw/plugin-sdk/runtime-env";
import { evaluateSupplementalContextVisibility } from "openclaw/plugin-sdk/security-runtime";
import { expandTelegramAllowFromWithAccessGroups } from "./access-groups.js";
import { resolveTelegramAccount, resolveTelegramMediaRuntimeOptions } from "./accounts.js";
import { isTelegramCloudApiRoot } from "./api-root.js";
import { normalizeAllowFrom } from "./bot-access.js";
import { TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB } from "./bot-handlers.media.js";
import {
  buildSyntheticContext,
  createTelegramMessageContextRuntime,
  createTelegramMessageSessionRuntime,
  type TelegramPromptContextMessageSelection,
} from "./bot-handlers.message-context.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type { TelegramMessageContextOptions } from "./bot-message-context.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  createTelegramSpooledReplayParticipant,
  getTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayLifecycle,
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
  type TelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
  type TelegramSpooledReplaySettlementHold,
} from "./bot-processing-outcome.js";
import {
  hasLeadingBotCommandAddressedToOtherBot,
  projectTelegramCommandText,
} from "./bot/body-helpers.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import {
  buildTelegramGroupFrom,
  buildTelegramInboundOriginTarget,
  buildTelegramParentPeer,
  describeReplyTarget,
  getTelegramTextParts,
  resolveTelegramBotHasTopicsEnabled,
  resolveTelegramMessageThreadSpec,
  resolveTelegramPrimaryMedia,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import { renderTelegramTextEntities } from "./bot/inbound-text-entities.js";
import type { TelegramContext } from "./bot/types.js";
import {
  applyTelegramTargetSession,
  inspectTelegramConversationRouteAsync,
} from "./conversation-route.js";
import { resolveTelegramDirectPeerId } from "./dm-session-key.js";
import { isTelegramForumTopicTitleUpdate } from "./forum-service-message.js";
import {
  resolveTelegramGroupPromptSettings,
  resolveTelegramScopedGroupConfig,
} from "./group-config-helpers.js";
import { selectTelegramSenderMediaMessageIds } from "./group-history-window.js";
import { resolveTelegramNativeCommandBody } from "./ingress.js";
import type { TelegramCachedMessageNode, TelegramReplyChainEntry } from "./message-cache-codec.js";
import type { TelegramResolvedMedia } from "./message-cache-persistence.js";
import {
  claimTelegramMessageDispatchReplay,
  commitTelegramMessageDispatchReplay,
  createTelegramMessageDispatchReplayGuard,
  releaseTelegramMessageDispatchReplay,
} from "./message-dispatch-dedupe.js";
import {
  resolveTelegramInboundMediaUri,
  resolveTelegramPromptMediaPath,
} from "./prompt-media-path.js";
import { getTelegramRuntime } from "./runtime.js";
import { buildTelegramConversationId } from "./topic-conversation.js";

const mediaLog = createSubsystemLogger("telegram/media");

const HOUR_MS = 60 * 60_000;
const SENDER_MEDIA_MAX_AGE_MS = 2 * 60_000;
const SENDER_MEDIA_LIMIT = 4;
const TELEGRAM_MEDIA_BATCH_BUDGET_MS = 2 * 60_000;

function createMediaBatchBudget(): AbortSignal {
  const budget = new AbortController();
  setTimeout(
    () => budget.abort(new Error("Telegram media budget for this message ran out")),
    TELEGRAM_MEDIA_BATCH_BUDGET_MS,
  ).unref?.();
  return budget.signal;
}

function resolveRetainedTelegramMedia(params: {
  media?: TelegramResolvedMedia;
  sourceMessage: Parameters<typeof resolveMedia>[0]["ctx"]["message"];
  maxBytes: number;
  ttlHours?: number;
}): TelegramMediaRef | undefined {
  const media = params.media;
  if (!media || media.size > params.maxBytes) {
    return undefined;
  }
  if (params.ttlHours !== undefined && media.savedAt + params.ttlHours * HOUR_MS <= Date.now()) {
    return undefined;
  }
  const path = resolveTelegramInboundMediaUri(media.id);
  const fileName =
    params.sourceMessage.document?.file_name ??
    params.sourceMessage.audio?.file_name ??
    params.sourceMessage.video?.file_name ??
    params.sourceMessage.animation?.file_name;
  return path
    ? {
        path,
        kind: media.kind,
        fileUniqueId: media.fileUniqueId,
        ...(media.contentType ? { contentType: media.contentType } : {}),
        ...(fileName ? { fileName } : {}),
        ...(media.stickerMetadata ? { stickerMetadata: media.stickerMetadata } : {}),
      }
    : undefined;
}

export type TelegramBufferedCommandContext = {
  threadSpec: TelegramThreadSpec;
};

export function createTelegramMessagePipeline({
  nativeCommandNames,
  cfg,
  accountId,
  ownerAgentId,
  bot,
  opts,
  telegramTransport,
  runtime,
  telegramCfg,
  resolveTelegramGroupConfig,
  processMessage,
}: RegisterTelegramHandlerParams) {
  const { token } = opts;
  const readConfig = createRuntimeConfigReader(cfg);
  const cloudApi = isTelegramCloudApiRoot(telegramCfg.apiRoot);
  const defaultInboundMb = cloudApi ? TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB : 100;
  const resolveInboundMediaLimit = () => {
    const limit = resolveChannelMediaLimit({ cfg: readConfig(), channel: "telegram", accountId });
    const defaultBytes = defaultInboundMb * 1024 * 1024;
    if (cloudApi && (limit.source === "default" || limit.maxBytes >= defaultBytes)) {
      return { ...limit, maxBytes: defaultBytes, source: "platform" as const };
    }
    return limit.source === "default" ? { ...limit, maxBytes: defaultBytes } : limit;
  };
  const mediaRuntimeOptions = resolveTelegramMediaRuntimeOptions({
    cfg,
    accountId,
    token,
    transport: telegramTransport,
  });
  const resolveMediaRuntime = (...explicitSignals: AbortSignal[]) => {
    const abortSignals = [
      opts.mediaAbortSignal,
      opts.fetchAbortSignal,
      getTelegramSpooledReplayLifecycle()?.abortSignal,
      ...explicitSignals,
    ].filter((signal): signal is AbortSignal => signal !== undefined);
    return {
      ...mediaRuntimeOptions,
      resolveLimit: resolveInboundMediaLimit,
      abortSignal: abortSignals.length > 1 ? AbortSignal.any(abortSignals) : abortSignals[0],
      budget: createMediaBatchBudget(),
    };
  };
  const sessionRuntime = createTelegramMessageSessionRuntime({
    accountId,
    resolveTelegramGroupConfig,
  });
  const { resolveTelegramSessionState, resolvePromptContextAmbientWatermark } = sessionRuntime;
  const {
    recordMessageForReplyChain,
    recordMessageResolvedMedia,
    recordReplyMessageResolvedMedia,
    resolveCachedMessageThreadSpec,
    getCachedMessage,
    buildReplyChainForMessage,
    toReplyChainEntry,
    buildPromptContextForMessage,
  } = createTelegramMessageContextRuntime({
    cfg,
    accountId,
    ownerAgentId,
    opts,
    telegramCfg,
  });
  const readMessageEdit = async (msg: Message): Promise<Message | undefined> => {
    if (!msg.from) {
      return undefined;
    }
    const node = await getCachedMessage(msg.chat.id, String(msg.message_id));
    if (node?.editUpdateId === undefined || node.senderId !== String(msg.from.id)) {
      return undefined;
    }
    if (
      resolveTelegramPrimaryMedia(msg)?.fileRef.file_unique_id !==
      resolveTelegramPrimaryMedia(node.sourceMessage)?.fileRef.file_unique_id
    ) {
      return msg;
    }
    return {
      ...msg,
      text: node.sourceMessage.text,
      entities: node.sourceMessage.entities,
      caption: node.sourceMessage.caption,
      caption_entities: node.sourceMessage.caption_entities,
    };
  };
  const refreshBufferedMessages = async <T extends { ctx: TelegramContext; msg: Message }>(
    entries: T[],
    commandContext: TelegramBufferedCommandContext | undefined,
    assemble: (messages: readonly Message[]) => ReturnType<typeof getTelegramTextParts>,
  ): Promise<T[]> => {
    const refreshed = await Promise.all(
      entries.map(async (entry) => {
        const msg = await readMessageEdit(entry.msg);
        return msg && msg !== entry.msg
          ? { ...entry, msg, ctx: buildSyntheticContext(entry.ctx, msg) }
          : entry;
      }),
    );
    if (refreshed.every((entry, index) => entry === entries[index])) {
      return entries;
    }
    if (entries.some(({ msg }) => msg.forward_origin)) {
      return refreshed;
    }
    const hasExecutableCommand = getTelegramRuntime().channel.commands.hasExecutableCommand;
    if (!hasExecutableCommand) {
      return entries;
    }
    const botUsername = entries[0]?.ctx.me?.username;
    const commandTexts: string[] = [];
    for (const source of [entries, refreshed]) {
      const parts = assemble(source.map((entry) => entry.msg));
      const primary = source[0]?.msg;
      commandTexts.push(projectTelegramCommandText(parts));
      if (
        (typeof primary?.text === "string" &&
          resolveTelegramNativeCommandBody({
            msg: { ...primary, text: parts.text, entities: parts.entities },
            nativeCommandNames,
            botUsername,
          }) !== undefined) ||
        (botUsername &&
          hasLeadingBotCommandAddressedToOtherBot(
            { text: parts.text, entities: parts.entities },
            botUsername,
          ))
      ) {
        return entries;
      }
    }
    const { msg, ctx } = entries[0]!;
    const runtimeCfg = readConfig();
    const chatId = msg.chat.id;
    const senderId = msg.from?.id;
    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    const threadSpec = commandContext?.threadSpec ?? resolveTelegramMessageThreadSpec(msg);
    const { groupConfig, topicConfig } = resolveTelegramGroupConfig(
      chatId,
      threadSpec.id,
      runtimeCfg,
    );
    const inspected = await inspectTelegramConversationRouteAsync({
      cfg: runtimeCfg,
      accountId,
      chatId,
      isGroup,
      threadSpec,
      senderId,
      topicAgentId: topicConfig?.agentId,
    });
    const route = applyTelegramTargetSession({
      cfg: runtimeCfg,
      ...inspected,
      chatId,
      isGroup,
      senderId,
      dmThreadId: threadSpec.scope === "dm" ? threadSpec.id : undefined,
      botHasTopicsEnabled:
        (threadSpec.scope === "dm" &&
          (msg.is_topic_message === true || isTelegramForumTopicTitleUpdate(msg))) ||
        resolveTelegramBotHasTopicsEnabled(ctx.me),
    });
    const sessionContext = await opts.buildContext({
      channel: "telegram",
      accountId: route.accountId,
      from: isGroup ? buildTelegramGroupFrom(chatId, threadSpec) : `telegram:${chatId}`,
      sender: { id: senderId != null ? String(senderId) : undefined },
      conversation: {
        kind: isGroup ? "group" : "direct",
        id: String(chatId),
        routePeer: {
          kind: isGroup ? "group" : "direct",
          id: isGroup
            ? buildTelegramConversationId({ chatId, thread: threadSpec })
            : resolveTelegramDirectPeerId({ chatId, senderId }),
        },
        parentId: buildTelegramParentPeer({ isGroup, resolvedThreadId: threadSpec.id, chatId })?.id,
        threadId: threadSpec.id != null ? String(threadSpec.id) : undefined,
      },
      route: { ...route, routeSessionKey: route.sessionKey },
      reply: {
        to: buildTelegramInboundOriginTarget(chatId, threadSpec),
        messageThreadId: threadSpec.id,
      },
      message: { rawBody: "" },
    });
    const commandOptions = {
      botUsername,
      channel: "telegram",
      agentId: route.agentId,
      sessionContext,
      skillContext: {
        sessionKey: route.sessionKey,
        skillFilter: resolveTelegramGroupPromptSettings({ groupConfig, topicConfig }).skillFilter,
      },
      groupContext:
        msg.chat.type === "private"
          ? undefined
          : { Provider: "telegram", AccountId: accountId, BotUsername: botUsername },
    };
    return (await hasExecutableCommand(commandTexts, runtimeCfg, commandOptions))
      ? entries
      : refreshed;
  };
  const replayGuard = createTelegramMessageDispatchReplayGuard({
    onDiskError: (error) => {
      runtime.error?.(danger(`[telegram] message dispatch dedupe store failed: ${String(error)}`));
    },
  });
  const mergeDispatchDedupeClaims = (
    ...groups: Array<readonly ChannelReplayClaimHandle[] | undefined>
  ) => [...new Set(groups.flatMap((group) => group ?? []))];
  const releaseDispatchDedupeClaims = (
    claims: readonly ChannelReplayClaimHandle[],
    error?: unknown,
  ) => {
    releaseTelegramMessageDispatchReplay({ claims, error });
  };
  const commitDispatchDedupeClaims = async (
    claims: readonly ChannelReplayClaimHandle[],
    options: { requirePersistent?: boolean } = {},
  ) => {
    await commitTelegramMessageDispatchReplay({ guard: replayGuard, claims, ...options });
  };
  const settleSpooledReplayParticipants = (
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
    result: TelegramMessageProcessingResult,
  ) => {
    for (const participant of new Set(participants)) {
      participant.settle(result);
    }
  };
  const beginSpooledReplaySettlementHolds = (
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
  ) => {
    const holds: TelegramSpooledReplaySettlementHold[] = [];
    const releaseHolds: TelegramSpooledReplaySettlementHold["release"] = (mode) => {
      for (const hold of holds) {
        hold.release(mode);
      }
    };
    for (const participant of new Set(participants)) {
      const hold = participant.beginSettlementHold();
      if (!hold) {
        releaseHolds("replay-pending");
        const reason = participant.abortSignal.reason;
        throw reason instanceof Error
          ? reason
          : new Error(
              `telegram spooled replay participant ${participant.key} settled before durable adoption`,
            );
      }
      holds.push(hold);
    }
    return releaseHolds;
  };
  const claimMessageDispatchDedupe = async (
    msg: Message,
    botUserId: number,
  ): Promise<{ process: true; claims: ChannelReplayClaimHandle[] } | { process: false }> => {
    const claim = await claimTelegramMessageDispatchReplay({
      guard: replayGuard,
      accountId,
      botUserId,
      msg,
    });
    if (claim.kind === "duplicate") {
      return { process: false };
    }
    return { process: true, claims: claim.kind === "claimed" ? [claim.handle] : [] };
  };

  const processMessageWithReplyChain = async (params: {
    ctx: TelegramContext;
    msg: Message;
    allMedia: TelegramMediaRef[];
    promptContextMessageSelection?: TelegramPromptContextMessageSelection;
    storeAllowFrom: string[];
    options: TelegramMessageContextOptions &
      Required<Pick<TelegramMessageContextOptions, "channelIngressResolvers">>;
    dispatchDedupeClaims?: ChannelReplayClaimHandle[];
    spooledReplayParticipants?: readonly TelegramSpooledReplayDeferredParticipant[];
    spooledReplayAbortSignal?: AbortSignal;
    onTurnDeferred?: () => void;
  }): Promise<TelegramMessageProcessingResult> => {
    let dispatchDedupeCommitted = false;
    let callbackReplayClaimed = false;
    let spooledReplayFinalResult: TelegramMessageProcessingResult | undefined;
    let spooledReplayFinalization: Promise<TelegramMessageProcessingResult> | undefined;
    const durableMediaReplay =
      isTelegramSpooledReplayUpdate(params.ctx.update) ||
      Boolean(params.spooledReplayParticipants?.length);
    const spooledReplay = params.options?.spooledReplay === true || durableMediaReplay;
    const explicitParticipants = params.spooledReplayParticipants ?? [];
    const frameParticipant =
      spooledReplay &&
      explicitParticipants.length === 0 &&
      params.options?.isolateSpooledReplaySettlement !== true
        ? (getTelegramSpooledReplayDeferredParticipant() ??
          createTelegramSpooledReplayDeferredParticipant(
            `message:${params.msg.chat.id}:${params.msg.message_id}`,
          ) ??
          undefined)
        : undefined;
    const ingressSpooledReplayParticipants = [
      ...explicitParticipants,
      ...(frameParticipant ? [frameParticipant] : []),
    ];
    const processingParticipant =
      explicitParticipants.length > 0
        ? createTelegramSpooledReplayParticipant(
            `message-processing:${params.msg.chat.id}:${params.msg.message_id}`,
            explicitParticipants,
          )
        : frameParticipant;
    if (processingParticipant && explicitParticipants.length > 0) {
      for (const participant of explicitParticipants) {
        void participant.task.then((result) => {
          processingParticipant.settle(result);
        });
      }
    }
    const spooledReplayParticipants = [
      ...new Set([
        ...ingressSpooledReplayParticipants,
        ...(processingParticipant ? [processingParticipant] : []),
      ]),
    ];
    const finalizeSpooledReplayResult = async (
      result: TelegramMessageProcessingResult,
    ): Promise<TelegramMessageProcessingResult> => {
      if (spooledReplayFinalResult) {
        return spooledReplayFinalResult;
      }
      if (spooledReplayFinalization) {
        return await spooledReplayFinalization;
      }
      const finalization = (async () => {
        if (result.kind === "completed" || result.kind === "dropped") {
          const releaseSettlementHolds = beginSpooledReplaySettlementHolds(
            ingressSpooledReplayParticipants,
          );
          try {
            await commitDispatchDedupeClaims(params.dispatchDedupeClaims ?? [], {
              requirePersistent: true,
            });
          } catch (error) {
            releaseSettlementHolds("replay-pending");
            throw error;
          }
          releaseSettlementHolds("discard-pending");
          dispatchDedupeCommitted = true;
        } else {
          releaseDispatchDedupeClaims(
            params.dispatchDedupeClaims ?? [],
            result.kind === "failed-retryable" ? result.error : undefined,
          );
        }
        spooledReplayFinalResult = result;
        settleSpooledReplayParticipants(spooledReplayParticipants, result);
        return result;
      })();
      spooledReplayFinalization = finalization;
      try {
        return await finalization;
      } finally {
        if (!spooledReplayFinalResult && spooledReplayFinalization === finalization) {
          spooledReplayFinalization = undefined;
        }
      }
    };
    try {
      const callback = params.ctx.update?.callback_query;
      if (spooledReplay && callback && params.onTurnDeferred) {
        const botUserId = params.ctx.me?.id ?? opts.botInfo?.id;
        if (botUserId == null || !callback.id) {
          throw new Error("Telegram callback identity is unavailable");
        }
        const claim = await claimTelegramMessageDispatchReplay({
          guard: replayGuard,
          accountId,
          botUserId,
          msg: params.msg,
          callbackQueryId: callback.id,
        });
        if (claim.kind === "duplicate") {
          return await finalizeSpooledReplayResult({ kind: "completed" });
        }
        if (claim.kind !== "claimed") {
          throw new Error("Telegram callback replay claim is unavailable");
        }
        params.dispatchDedupeClaims = mergeDispatchDedupeClaims(params.dispatchDedupeClaims, [
          claim.handle,
        ]);
        callbackReplayClaimed = true;
      }
      const runtimeCfg = getRuntimeConfig();
      const runtimeTelegramCfg = resolveTelegramAccount({ cfg: runtimeCfg, accountId }).config;
      const replyChainNodes = await buildReplyChainForMessage(params.msg);
      const isGroupConversation =
        params.msg.chat.type === "group" || params.msg.chat.type === "supergroup";
      const scopedThreadId = resolveTelegramMessageThreadSpec(params.msg).id;
      const { groupConfig, topicConfig } = resolveTelegramScopedGroupConfig(
        runtimeTelegramCfg,
        params.msg.chat.id,
        scopedThreadId,
      );
      const scopedAllowFrom = firstDefined(topicConfig?.allowFrom, groupConfig?.allowFrom);
      const configuredGroupAllowFrom =
        scopedAllowFrom ??
        opts.groupAllowFrom ??
        runtimeTelegramCfg.groupAllowFrom ??
        runtimeTelegramCfg.allowFrom ??
        opts.allowFrom;
      const contextVisibilityMode = resolveChannelContextVisibilityMode({
        cfg: runtimeCfg,
        channel: "telegram",
        accountId,
      });
      const shouldHydrateReplyMedia = async (
        node: Pick<TelegramReplyChainEntry, "senderId">,
        index: number,
      ): Promise<boolean> => {
        if (!isGroupConversation) {
          return true;
        }
        const expandedAllowFrom = await expandTelegramAllowFromWithAccessGroups({
          cfg: runtimeCfg,
          allowFrom: configuredGroupAllowFrom,
          accountId,
          senderId: node.senderId,
        });
        const effectiveAllow = normalizeAllowFrom(expandedAllowFrom);
        const senderAllowed = effectiveAllow.hasEntries
          ? isSenderIdAllowed(effectiveAllow, node.senderId, true)
          : true;
        return evaluateSupplementalContextVisibility({
          mode: contextVisibilityMode,
          kind: index === 0 ? "quote" : "thread",
          senderAllowed,
        }).include;
      };
      const replyCtx = params.ctx;
      const mediaRuntime = resolveMediaRuntime(
        ...spooledReplayParticipants.map((participant) => participant.abortSignal),
        ...(params.spooledReplayAbortSignal ? [params.spooledReplayAbortSignal] : []),
      );
      const replyMedia: TelegramMediaRef[] = [];
      const replyChain: TelegramReplyChainEntry[] = [];
      const seenFileUniqueIds = new Set(
        params.allMedia.flatMap((media) =>
          media.fileUniqueId && !media.unavailable ? [media.fileUniqueId] : [],
        ),
      );
      const hydrateMedia = async (
        sourceMessage: Parameters<typeof resolveMedia>[0]["ctx"]["message"],
        replyFileId: string,
        node?: TelegramCachedMessageNode,
      ): Promise<TelegramMediaRef | undefined> => {
        let mediaRef: TelegramMediaRef | undefined;
        try {
          mediaRuntime.abortSignal?.throwIfAborted();
          const { maxBytes } = mediaRuntime.resolveLimit();
          const retainedMedia = resolveRetainedTelegramMedia({
            media: node?.resolvedMedia,
            sourceMessage,
            maxBytes,
            ttlHours: cfg.attachments?.ttlHours,
          });
          if (retainedMedia) {
            return retainedMedia;
          }
          const media = await resolveMedia({
            ctx: {
              message: sourceMessage,
              me: replyCtx.me,
              getFile: async (signal) => await bot.api.getFile(replyFileId, signal),
            },
            maxBytes,
            ...mediaRuntime,
          });
          if (!media) {
            return undefined;
          }
          mediaRef = {
            path: media.path,
            kind: media.kind,
            fileUniqueId: media.fileUniqueId,
            ...(media.contentType ? { contentType: media.contentType } : {}),
            ...(media.fileName ? { fileName: media.fileName } : {}),
            ...(media.stickerMetadata ? { stickerMetadata: media.stickerMetadata } : {}),
          };
          if (node) {
            await recordReplyMessageResolvedMedia({
              chatId: node.sourceMessage.chat.id,
              messageId: node.messageId,
              media,
              botUserId: replyCtx.me?.id,
            });
          }
        } catch (err) {
          if (mediaRuntime.abortSignal?.aborted && durableMediaReplay) {
            recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: err });
            throw err;
          }
          mediaLog.warn(`reply media fetch failed: ${String(err)}`, {
            chatId: replyCtx.message.chat.id,
          });
        }
        return mediaRef;
      };
      for (const [index, node] of replyChainNodes.entries()) {
        const replyPrimaryMedia = resolveTelegramPrimaryMedia(node.sourceMessage);
        const replyFileId = replyPrimaryMedia?.fileRef.file_id;
        const replyFileUniqueId =
          node.resolvedMedia?.fileUniqueId ?? replyPrimaryMedia?.fileRef.file_unique_id;
        const mediaRef =
          replyFileId &&
          (!replyFileUniqueId || !seenFileUniqueIds.has(replyFileUniqueId)) &&
          (await shouldHydrateReplyMedia(node, index))
            ? await hydrateMedia(node.sourceMessage, replyFileId, node)
            : undefined;
        if (mediaRef) {
          replyMedia.push(mediaRef);
          if (mediaRef.fileUniqueId) {
            seenFileUniqueIds.add(mediaRef.fileUniqueId);
          }
        }
        replyChain.push(toReplyChainEntry(node, replyCtx, mediaRef));
      }
      const externalReply =
        replyChainNodes.length === 0 && !replyCtx.message.reply_to_message
          ? replyCtx.message.external_reply
          : undefined;
      const externalPrimaryMedia = resolveTelegramPrimaryMedia(externalReply);
      const externalFileId = externalPrimaryMedia?.fileRef.file_id;
      const externalFileUniqueId = externalPrimaryMedia?.fileRef.file_unique_id;
      const externalTarget = externalFileId ? describeReplyTarget(replyCtx.message) : null;
      if (
        externalReply &&
        externalFileId &&
        externalTarget &&
        (!externalFileUniqueId || !seenFileUniqueIds.has(externalFileUniqueId)) &&
        (await shouldHydrateReplyMedia(externalTarget, 0))
      ) {
        const mediaRef = await hydrateMedia(externalReply, externalFileId);
        if (mediaRef) {
          replyMedia.push(mediaRef);
        }
      }
      const resolveBufferedReplyMedia = async (message: Message) => {
        const source = message.reply_to_message ?? message.external_reply;
        const primary = resolveTelegramPrimaryMedia(source);
        if (!source || !primary) {
          return undefined;
        }
        const uniqueId = primary.fileRef.file_unique_id;
        if (uniqueId) {
          const retained = replyMedia.find((media) => media.fileUniqueId === uniqueId);
          if (retained || seenFileUniqueIds.has(uniqueId)) {
            return retained;
          }
        }
        const node = message.reply_to_message
          ? await getCachedMessage(message.chat.id, String(message.reply_to_message.message_id))
          : undefined;
        const media = await hydrateMedia(source, primary.fileRef.file_id, node ?? undefined);
        if (media) {
          replyMedia.push(media);
          if (media.fileUniqueId) {
            seenFileUniqueIds.add(media.fileUniqueId);
          }
        }
        return media;
      };
      const promptContextMediaByMessageId = new Map<string, TelegramMediaRef>();
      const currentMessageId =
        typeof params.msg.message_id === "number" ? String(params.msg.message_id) : undefined;
      for (const [index, media] of params.allMedia.entries()) {
        const messageId = media.sourceMessageId ?? (index === 0 ? currentMessageId : undefined);
        const promptMediaPath = media.path ? resolveTelegramPromptMediaPath(media.path) : undefined;
        if (messageId && promptMediaPath) {
          promptContextMediaByMessageId.set(messageId, {
            ...media,
            path: promptMediaPath,
          });
        }
      }
      for (const entry of replyChain) {
        const promptMediaPath = entry.mediaPath
          ? resolveTelegramPromptMediaPath(entry.mediaPath)
          : undefined;
        const inferredKind = kindFromMime(entry.mediaType);
        const mediaKind =
          entry.mediaKind ??
          (inferredKind && inferredKind !== "unknown" ? inferredKind : "document");
        if (entry.messageId && entry.mediaPath && promptMediaPath) {
          promptContextMediaByMessageId.set(entry.messageId, {
            path: promptMediaPath,
            kind: mediaKind,
            ...(entry.mediaType ? { contentType: entry.mediaType } : {}),
          });
        }
      }
      const buildPromptContext = () =>
        buildPromptContextForMessage(
          params.ctx,
          params.msg,
          replyChainNodes,
          runtimeCfg,
          runtimeTelegramCfg,
          params.options,
          promptContextMediaByMessageId,
          params.promptContextMessageSelection,
        );
      const promptContext = await buildPromptContext();
      const resolveSenderMedia = async () => {
        const senderId = params.msg.from?.id;
        if (senderId == null) {
          return undefined;
        }
        const messageIds = selectTelegramSenderMediaMessageIds({
          promptContext,
          senderId: String(senderId),
          sinceMs: params.msg.date * 1000 - SENDER_MEDIA_MAX_AGE_MS,
        });
        const photos = [];
        for (const messageId of messageIds) {
          const node = await getCachedMessage(params.msg.chat.id, messageId);
          const primary = resolveTelegramPrimaryMedia(node?.sourceMessage);
          if (node && primary?.kind === "image") {
            photos.push({ messageId, node, fileId: primary.fileRef.file_id });
          }
        }
        const media: TelegramMediaRef[] = [];
        for (const { messageId, node, fileId } of photos.slice(-SENDER_MEDIA_LIMIT)) {
          const mediaRef = await hydrateMedia(node.sourceMessage, fileId, node);
          if (!mediaRef) {
            continue;
          }
          media.push({ ...mediaRef, sourceMessageId: messageId });
          if (mediaRef.fileUniqueId) {
            seenFileUniqueIds.add(mediaRef.fileUniqueId);
          }
          const promptMediaPath = mediaRef.path
            ? resolveTelegramPromptMediaPath(mediaRef.path)
            : undefined;
          if (promptMediaPath) {
            promptContextMediaByMessageId.set(messageId, { ...mediaRef, path: promptMediaPath });
          }
        }
        return media.length > 0 ? { media, promptContext: await buildPromptContext() } : undefined;
      };
      const { msg } = params;
      const readQueuedEdit =
        params.ctx.update?.message &&
        msg.chat.type === "private" &&
        msg.from &&
        (msg.text ||
          msg.caption ||
          (params.allMedia.length > 0 && !msg.sticker && !msg.video_note)) &&
        !msg.media_group_id &&
        !params.options.bufferedMessages
          ? async () => {
              const edited = await readMessageEdit(msg);
              if (!edited) {
                return undefined;
              }
              const { text, entities } = getTelegramTextParts(edited);
              return renderTelegramTextEntities(text, entities).trim();
            }
          : undefined;
      const result = await processMessage({
        ctx: params.ctx,
        allMedia: params.allMedia,
        storeAllowFrom: params.storeAllowFrom,
        turnContext: {
          cfg: runtimeCfg,
          telegramCfg: runtimeTelegramCfg,
          onDispatchStart: async () => {
            await commitDispatchDedupeClaims(params.dispatchDedupeClaims ?? []);
            dispatchDedupeCommitted = true;
          },
          onTurnDeferred: params.onTurnDeferred,
          readQueuedEdit,
          callbackReplayClaimed,
          spooledReplayAbortSignal: params.spooledReplayAbortSignal,
          spooledReplayParticipant: processingParticipant,
          finalizeSpooledReplayResult,
          completeSpooledReplayAfterIrrevocableAdoption: async () =>
            await finalizeSpooledReplayResult({ kind: "completed" }),
        },
        options: params.options,
        replyMedia,
        replyChain,
        resolveBufferedReplyMedia,
        promptContext,
        ...(params.allMedia.length === 0 && replyMedia.length === 0 ? { resolveSenderMedia } : {}),
      });
      if (spooledReplay) {
        return await finalizeSpooledReplayResult(result);
      }
      if (result.kind === "completed" && !dispatchDedupeCommitted) {
        await commitDispatchDedupeClaims(params.dispatchDedupeClaims ?? []);
      } else if (result.kind !== "completed" && !dispatchDedupeCommitted) {
        releaseDispatchDedupeClaims(params.dispatchDedupeClaims ?? []);
      }
      return result;
    } catch (err) {
      if (spooledReplay) {
        return await finalizeSpooledReplayResult({ kind: "failed-retryable", error: err });
      }
      if (!dispatchDedupeCommitted) {
        releaseDispatchDedupeClaims(params.dispatchDedupeClaims ?? [], err);
      }
      throw err;
    }
  };

  return {
    refreshBufferedMessages,
    resolveMediaRuntime,
    mergeDispatchDedupeClaims,
    releaseDispatchDedupeClaims,
    settleSpooledReplayParticipants,
    claimMessageDispatchDedupe,
    resolveTelegramSessionState,
    resolvePromptContextAmbientWatermark,
    recordMessageForReplyChain,
    recordMessageResolvedMedia,
    resolveCachedMessageThreadSpec,
    processMessageWithReplyChain,
  };
}

export type TelegramMessagePipeline = ReturnType<typeof createTelegramMessagePipeline>;
export type TelegramMediaRuntime = ReturnType<TelegramMessagePipeline["resolveMediaRuntime"]>;
