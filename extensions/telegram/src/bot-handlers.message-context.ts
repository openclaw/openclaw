import type { Message } from "grammy/types";
import { resolveDefaultModelForAgent } from "openclaw/plugin-sdk/agent-runtime";
import { formatMediaPlaceholderText } from "openclaw/plugin-sdk/channel-inbound";
import { resolveStoredModelOverrideAsync } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import {
  getSessionEntryAsync,
  readAmbientTranscriptWatermarkAsync,
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { asFiniteNumber } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type {
  TelegramAmbientTranscriptWatermark,
  TelegramMessageContextOptions,
  TelegramPromptContextEntry,
} from "./bot-message-context.types.js";
import { projectTelegramCommandText } from "./bot/body-helpers.js";
import {
  buildSenderName,
  getTelegramTextParts,
  resolveTelegramPrimaryMedia,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import {
  resolveTelegramConversationRoute,
  resolveTelegramTargetSession,
} from "./conversation-route.js";
import { resolveTelegramDmHistoryLimit } from "./dm-history.js";
import {
  buildTelegramSelfSenderName,
  isTelegramHistoryEntryAfterAmbientWatermark,
  isTelegramSelfSenderName,
} from "./group-history-window.js";
import { isTelegramHistoryNodeAllowed, readTelegramHistoryWindow } from "./history-policy.js";
import {
  normalizeMessageNode,
  resolveProviderObservedTelegramThreadSpec,
  type TelegramCachedMessageNode,
  type TelegramReplyChainEntry,
} from "./message-cache-codec.js";
import {
  resolveTelegramMessageCacheScope,
  type TelegramResolvedMedia,
} from "./message-cache-persistence.js";
import {
  buildTelegramConversationContext,
  buildTelegramReplyChain,
  createTelegramMessageCache,
  TelegramMessageMediaChangedError,
} from "./message-cache.js";
import { resolveCompleteTelegramPromptContextProjectionIds } from "./prompt-context-projection.js";
import {
  resolveTelegramInboundMediaUri,
  resolveTelegramPromptMediaPath,
} from "./prompt-media-path.js";

const HOUR_MS = 60 * 60_000;

export function resolveRetainedTelegramMedia(params: {
  media?: TelegramResolvedMedia;
  sourceMessage: Pick<Message, "document" | "audio" | "video" | "animation">;
  maxBytes?: number;
  ttlHours?: number;
}): TelegramMediaRef | undefined {
  const media = params.media;
  if (!media || (params.maxBytes !== undefined && media.size > params.maxBytes)) {
    return undefined;
  }
  // The gateway's configured retention sweep owns file expiry. Mirror that
  // deadline here so reply hydration never polls the filesystem for freshness.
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

export type TelegramPromptContextMessageSelection = ReadonlyMap<string, Message | "exclude">;

export type ResolveTelegramSessionStateParams = {
  chatId: number | string;
  isGroup: boolean;
  threadSpec: TelegramThreadSpec;
  botHasTopicsEnabled?: boolean;
  senderId?: string | number;
  runtimeCfg: OpenClawConfig;
};

export type ResolvePromptContextAmbientWatermarkParams = {
  chatId: number | string;
  isGroup: boolean;
  resolvedThreadId?: number;
  sessionKey: string;
  storePath: string;
};

export function promptContextBoundaryOptions(
  timestampMs?: number,
  ambientWatermark?: TelegramAmbientTranscriptWatermark,
): Pick<
  TelegramMessageContextOptions,
  "promptContextMinTimestampMs" | "promptContextAmbientWatermark"
> {
  const promptContextMinTimestampMs = asFiniteNumber(timestampMs);
  return {
    ...(promptContextMinTimestampMs === undefined ? {} : { promptContextMinTimestampMs }),
    ...(ambientWatermark === undefined ? {} : { promptContextAmbientWatermark: ambientWatermark }),
  };
}

export function latestPromptContextMinTimestampMs(
  ...timestamps: Array<number | undefined>
): number | undefined {
  const finite = timestamps.map(asFiniteNumber).filter((timestamp) => timestamp !== undefined);
  return finite.length > 0 ? Math.max(...finite) : undefined;
}

export const latestPromptContextAmbientWatermark = (
  ...watermarks: Array<TelegramAmbientTranscriptWatermark | undefined>
): TelegramAmbientTranscriptWatermark | undefined =>
  watermarks.findLast((watermark) => watermark !== undefined);

export function buildSyntheticTextMessage(params: {
  base: Message.ServiceMessage;
  text: string;
  entities?: Message["entities"];
  date?: number;
  from?: Message["from"];
}): Message {
  const message: Message = {
    ...params.base,
    ...(params.from ? { from: params.from } : {}),
    text: params.text,
    ...(params.date != null ? { date: params.date } : {}),
  };
  delete message.caption;
  delete message.caption_entities;
  if (params.entities?.length) {
    message.entities = params.entities;
  } else {
    delete message.entities;
  }
  return message;
}

export const buildSyntheticContext = (
  ctx: Pick<TelegramContext, "me" | "getFile" | "update">,
  message: Message,
): TelegramContext => ({
  message,
  update: ctx.update,
  me: ctx.me,
  getFile: ctx.getFile.bind(ctx),
});

export function formatTelegramAmbientTranscriptBody(
  messages: readonly Message[],
): string | undefined {
  const lines = messages.map((msg) => {
    const text = getTelegramTextParts(msg).text.trim();
    const media = resolveTelegramPrimaryMedia(msg);
    const body = text || formatMediaPlaceholderText(media ? [{ kind: media.kind }] : [{}]);
    const messageId = msg.message_id ? `#${msg.message_id}` : undefined;
    const sender = buildSenderName(msg);
    const prefix = [messageId, sender].filter(Boolean).join(" ");
    return prefix ? `${prefix}: ${body}` : body;
  });
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function createTelegramMessageSessionRuntime({
  accountId,
  resolveTelegramGroupConfig,
}: Pick<RegisterTelegramHandlerParams, "accountId" | "resolveTelegramGroupConfig">) {
  const loadSessionEntry = getSessionEntryAsync;
  const resolveTelegramSessionState = async (params: ResolveTelegramSessionStateParams) => {
    const dmThreadId = params.threadSpec.scope === "dm" ? params.threadSpec.id : undefined;
    const { topicConfig } = resolveTelegramGroupConfig(
      params.chatId,
      params.threadSpec.id,
      params.runtimeCfg,
    );
    const { route, bindingMode } = await resolveTelegramConversationRoute({
      ...params,
      cfg: params.runtimeCfg,
      accountId,
      topicAgentId: topicConfig?.agentId,
    });
    const sessionKey = resolveTelegramTargetSession({
      ...params,
      cfg: params.runtimeCfg,
      route,
      bindingMode,
      dmThreadId,
    });
    const storePath = resolveStorePath(params.runtimeCfg.session?.store, {
      agentId: route.agentId,
    });
    const entry = await loadSessionEntry({ agentId: route.agentId, storePath, sessionKey });
    const storedOverride = await resolveStoredModelOverrideAsync({
      sessionEntry: entry,
      loadSessionEntry: (parentSessionKey) =>
        loadSessionEntry({ agentId: route.agentId, storePath, sessionKey: parentSessionKey }),
      sessionKey,
      defaultProvider: resolveDefaultModelForAgent({
        cfg: params.runtimeCfg,
        agentId: route.agentId,
      })?.provider,
    });
    const provider = entry?.modelProvider?.trim();
    const model = entry?.model?.trim();
    const modelCfg = params.runtimeCfg.agents?.defaults?.model;
    return {
      agentId: route.agentId,
      bindingMode,
      ...(bindingMode.kind === "runtime-bound" ? { route } : {}),
      sessionEntry: entry,
      sessionKey,
      storePath,
      model: storedOverride
        ? storedOverride.provider
          ? `${storedOverride.provider}/${storedOverride.model}`
          : storedOverride.model
        : provider && model
          ? `${provider}/${model}`
          : typeof modelCfg === "string"
            ? modelCfg
            : modelCfg?.primary,
    };
  };

  const resolvePromptContextAmbientWatermark = async (
    params: ResolvePromptContextAmbientWatermarkParams,
  ): Promise<TelegramAmbientTranscriptWatermark | undefined> => {
    if (!params.isGroup) {
      return undefined;
    }
    const key = resolveAmbientTranscriptWatermarkKey({
      channel: "telegram",
      accountId,
      conversationId: String(params.chatId),
      ...(params.resolvedThreadId !== undefined ? { threadId: params.resolvedThreadId } : {}),
    });
    return await readAmbientTranscriptWatermarkAsync({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      key,
    });
  };

  return { resolveTelegramSessionState, resolvePromptContextAmbientWatermark };
}

export function createTelegramMessageContextRuntime({
  cfg,
  accountId,
  ownerAgentId,
  opts,
  telegramCfg,
  mediaMaxBytes,
}: Pick<RegisterTelegramHandlerParams, "cfg" | "accountId" | "ownerAgentId" | "telegramCfg"> & {
  mediaMaxBytes?: number;
  opts: Pick<RegisterTelegramHandlerParams["opts"], "botInfo">;
}) {
  const messageCache = createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(
      resolveStorePath(cfg.session?.store, {
        agentId: ownerAgentId,
      }),
    ),
  });
  const resolvePromptSender = (
    node: TelegramCachedMessageNode,
    ctx: TelegramContext,
  ): string | undefined => {
    const botInfo = ctx.me ?? opts.botInfo;
    const isAuthenticatedSelf =
      botInfo?.id != null &&
      (node.senderId === String(botInfo.id) ||
        node.sourceMessage.sender_business_bot?.id === botInfo.id);
    if (isAuthenticatedSelf) {
      return buildTelegramSelfSenderName(telegramCfg.name, botInfo);
    }
    if (node.senderId === "0" && node.sourceMessage.from?.is_bot === true) {
      return node.sender;
    }
    return isTelegramSelfSenderName(node.sender) ? `${node.sender} (Telegram sender)` : node.sender;
  };

  const recordMessageForReplyChain = (
    msg: Message,
    providerObservedThread?: TelegramThreadSpec,
    botUserId?: number,
    editUpdateId?: number,
  ) =>
    messageCache.record({
      accountId,
      chatId: msg.chat.id,
      msg,
      editUpdateId,
      historyEligible: true,
      ...(botUserId !== undefined ? { botUserId } : {}),
      ...(providerObservedThread ? { providerObservedThread } : {}),
      ...(providerObservedThread?.id != null ? { threadId: providerObservedThread.id } : {}),
    });

  const recordMessageResolvedMedia = async (params: {
    msg: Message;
    media: TelegramResolvedMedia;
    botUserId?: number;
  }) => {
    try {
      await messageCache.recordResolvedMedia({
        accountId,
        chatId: params.msg.chat.id,
        messageId: String(params.msg.message_id),
        media: params.media,
        ...(params.botUserId !== undefined ? { botUserId: params.botUserId } : {}),
      });
    } catch (error) {
      if (!(error instanceof TelegramMessageMediaChangedError)) {
        throw error;
      }
    }
  };

  const recordReplyMessageResolvedMedia = async (params: {
    chatId: string | number;
    messageId: string;
    media: TelegramResolvedMedia;
    botUserId?: number;
  }) => {
    const mediaParams = {
      accountId,
      chatId: params.chatId,
      messageId: params.messageId,
      media: params.media,
      ...(params.botUserId !== undefined ? { botUserId: params.botUserId } : {}),
    };
    if (await messageCache.get(mediaParams)) {
      await messageCache.recordResolvedMedia(mediaParams);
    }
  };

  const resolveCachedMessageThreadSpec = async (params: {
    chatId: number | string;
    messageId: number | string;
  }): Promise<{ threadSpec: TelegramThreadSpec; isTopicMessage: boolean } | undefined> => {
    const node = await messageCache.get({
      accountId,
      chatId: params.chatId,
      messageId: String(params.messageId),
    });
    const threadSpec = resolveProviderObservedTelegramThreadSpec(node);
    return threadSpec
      ? { threadSpec, isTopicMessage: node?.sourceMessage?.is_topic_message === true }
      : undefined;
  };

  const getCachedMessage = (chatId: number | string, messageId: string) =>
    messageCache.get({ accountId, chatId, messageId });

  const buildReplyChainForMessage = (msg: Message) =>
    buildTelegramReplyChain({ cache: messageCache, accountId, chatId: msg.chat.id, msg });

  const toReplyChainEntry = (
    node: TelegramCachedMessageNode,
    ctx: TelegramContext,
    media?: TelegramMediaRef,
  ): TelegramReplyChainEntry => {
    const {
      sourceMessage: _sourceMessage,
      editUpdateId: _editUpdateId,
      resolvedMedia: _resolvedMedia,
      promptContextProjectionMarker: _promptContextProjectionMarker,
      threadBinding: _threadBinding,
      ...entry
    } = node;
    const projectedEntry = { ...entry, sender: resolvePromptSender(node, ctx) };
    if (!media?.path) {
      return projectedEntry;
    }
    const { mediaRef: _mediaRef, ...entryWithoutProviderMediaRef } = projectedEntry;
    return {
      ...entryWithoutProviderMediaRef,
      mediaPath: media.path,
      mediaKind: media.kind,
      ...(media.contentType ? { mediaType: media.contentType } : {}),
    };
  };

  const buildPromptContextForMessage = async (
    ctx: TelegramContext,
    msg: Message,
    replyChainNodes: TelegramCachedMessageNode[],
    runtimeCfg: OpenClawConfig,
    runtimeTelegramCfg: TelegramAccountConfig,
    options?: TelegramMessageContextOptions,
    mediaByMessageId?: ReadonlyMap<string, TelegramMediaRef>,
    selectedMessageIds?: TelegramPromptContextMessageSelection,
    resolveHistoryContextMedia?: (
      nodes: readonly TelegramCachedMessageNode[],
    ) => Promise<ReadonlyMap<string, TelegramMediaRef> | void>,
  ): Promise<TelegramPromptContextEntry[]> => {
    const textParts = getTelegramTextParts(msg);
    const body = projectTelegramCommandText({
      ...textParts,
      commandSource: options?.preparedCommandSource ?? textParts.commandSource,
    }).trim();
    if (
      !msg.forward_origin &&
      !options?.bufferedMessages?.some((message) => message.forward_origin) &&
      /^\/(?:new|reset)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(body) &&
      !/^\/reset(?:@[A-Za-z0-9_]+)?\s+soft(?:\s|$)/i.test(body)
    ) {
      return [];
    }
    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    const groupHistoryLimit = resolvePromptHistoryLimit(
      runtimeTelegramCfg.historyLimit ?? runtimeCfg.messages?.groupChat?.historyLimit,
    );
    const dmHistoryLimit = resolveTelegramDmHistoryLimit({
      config: runtimeTelegramCfg,
      senderId: msg.from?.id,
    });
    if (
      (isGroup ? groupHistoryLimit : dmHistoryLimit) === 0 &&
      replyChainNodes.length === 0 &&
      !selectedMessageIds?.size
    ) {
      return [];
    }
    const messageId = typeof msg.message_id === "number" ? String(msg.message_id) : undefined;
    const currentNode = await messageCache.get({ accountId, chatId: msg.chat.id, messageId });
    const threadId =
      options?.threadSpec?.id ?? (currentNode?.threadId ? Number(currentNode.threadId) : undefined);
    const historyScope = {
      cache: messageCache,
      cfg: runtimeCfg,
      accountId,
      chatId: msg.chat.id,
      ...(Number.isFinite(threadId) ? { threadId } : {}),
      botUserId: ctx.me?.id ?? opts.botInfo?.id,
    };
    const conversationContext = await buildTelegramConversationContext({
      ...historyScope,
      messageId,
      replyChainNodes,
      recentLimit: isGroup ? 0 : dmHistoryLimit,
      replyTargetWindowSize: isGroup ? 0 : dmHistoryLimit > 0 ? 2 : 0,
      ...(options?.promptContextMinTimestampMs !== undefined
        ? { minTimestampMs: options.promptContextMinTimestampMs }
        : {}),
    });
    const conversationContextById = new Map(
      conversationContext.flatMap((entry) =>
        entry.node.messageId ? [[entry.node.messageId, entry] as const] : [],
      ),
    );
    if (isGroup && groupHistoryLimit > 0) {
      const history = await readTelegramHistoryWindow({
        ...historyScope,
        before: messageId,
        limit: groupHistoryLimit,
      });
      for (const node of history) {
        if (
          (options?.promptContextMinTimestampMs !== undefined &&
            node.timestamp !== undefined &&
            node.timestamp < options.promptContextMinTimestampMs) ||
          !isTelegramHistoryEntryAfterAmbientWatermark(node, options?.promptContextAmbientWatermark)
        ) {
          continue;
        }
        if (node.messageId && !conversationContextById.has(node.messageId)) {
          conversationContextById.set(node.messageId, { node });
        }
      }
    }
    for (const [selectedMessageId, selection] of selectedMessageIds ?? []) {
      if (selection === "exclude") {
        conversationContextById.delete(selectedMessageId);
        continue;
      }
      if (selectedMessageId === messageId || conversationContextById.has(selectedMessageId)) {
        continue;
      }
      const node = await messageCache.get({
        accountId,
        chatId: msg.chat.id,
        messageId: selectedMessageId,
      });
      if (
        node?.messageId &&
        (!isGroup || (await isTelegramHistoryNodeAllowed({ ...historyScope, node })))
      ) {
        conversationContextById.set(node.messageId, { node });
      }
    }
    const orderedEntries = Array.from(conversationContextById.values()).toSorted(
      (left, right) => Number(left.node.messageId) - Number(right.node.messageId),
    );
    const resolvedMediaByMessageId = new Map<string, TelegramMediaRef>(mediaByMessageId);
    const missingMediaNodes: TelegramCachedMessageNode[] = [];
    for (const { node } of orderedEntries) {
      if (!node.messageId || resolvedMediaByMessageId.has(node.messageId)) {
        continue;
      }
      const retained = resolveRetainedTelegramMedia({
        media: node.resolvedMedia,
        sourceMessage: node.sourceMessage,
        maxBytes: mediaMaxBytes,
        ttlHours: runtimeCfg.attachments?.ttlHours,
      });
      const promptMediaPath = retained?.path
        ? resolveTelegramPromptMediaPath(retained.path)
        : undefined;
      if (retained && promptMediaPath) {
        resolvedMediaByMessageId.set(node.messageId, { ...retained, path: promptMediaPath });
        continue;
      }
      if (node.mediaRef?.startsWith("telegram:file/")) {
        missingMediaNodes.push(node);
      }
    }
    if (missingMediaNodes.length > 0 && resolveHistoryContextMedia) {
      const hydrated = await resolveHistoryContextMedia(missingMediaNodes);
      if (hydrated) {
        for (const [hydratedMessageId, mediaRef] of hydrated) {
          if (!resolvedMediaByMessageId.has(hydratedMessageId)) {
            resolvedMediaByMessageId.set(hydratedMessageId, mediaRef);
          }
        }
      }
    }
    const cacheEntries = orderedEntries.map(({ node, isReplyTarget }) => {
      const media = node.messageId ? resolvedMediaByMessageId.get(node.messageId) : undefined;
      const selected = node.messageId
        ? (selectedMessageIds?.get(node.messageId) ??
          options?.bufferedMessages?.find(
            (message) => String(message.message_id) === node.messageId,
          ))
        : undefined;
      return {
        node,
        message: {
          message_id: node.messageId,
          thread_id: node.threadId,
          sender: resolvePromptSender(node, ctx),
          sender_id: node.senderId,
          sender_username: node.senderUsername,
          timestamp_ms: node.timestamp,
          body:
            selected && selected !== "exclude"
              ? normalizeMessageNode(selected, {}).body
              : node.body,
          media_type: media?.contentType ?? media?.kind ?? node.mediaType,
          media_path: media?.path,
          media_ref: media?.path ? undefined : node.mediaRef,
          reply_to_id: node.replyToId,
          is_reply_target: isReplyTarget === true ? true : undefined,
        },
      };
    });
    const completeProjectionIds = resolveCompleteTelegramPromptContextProjectionIds(
      cacheEntries.map((entry) => entry.node.promptContextProjectionMarker),
    );
    const messages = cacheEntries.map((entry) => entry.message);
    return messages.length > 0
      ? [
          {
            label: "Conversation context",
            source: "telegram",
            type: "chat_window",
            ...(completeProjectionIds.size > 0
              ? { sessionTranscriptDedupeMessageIds: [...completeProjectionIds] }
              : {}),
            payload: {
              order: "chronological",
              relation: "selected_for_current_message",
              messages,
            },
          },
        ]
      : [];
  };

  const isHistoryNodeAllowed = async (params: {
    cfg: OpenClawConfig;
    chatId: number | string;
    threadId?: number;
    botUserId?: number;
    node: TelegramCachedMessageNode;
  }) =>
    await isTelegramHistoryNodeAllowed({
      cache: messageCache,
      cfg: params.cfg,
      accountId,
      chatId: params.chatId,
      threadId: params.threadId,
      botUserId: params.botUserId,
      node: params.node,
    });

  return {
    recordMessageForReplyChain,
    recordMessageResolvedMedia,
    recordReplyMessageResolvedMedia,
    resolveCachedMessageThreadSpec,
    getCachedMessage,
    buildReplyChainForMessage,
    toReplyChainEntry,
    isHistoryNodeAllowed,
    buildPromptContextForMessage,
  };
}
