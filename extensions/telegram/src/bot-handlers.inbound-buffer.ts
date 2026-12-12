import type { Message } from "grammy/types";
import { shouldDebounceTextInbound } from "openclaw/plugin-sdk/channel-inbound";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import {
  isAbortRequestText,
  isBtwRequestText,
} from "openclaw/plugin-sdk/command-primitives-runtime";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  buildTelegramInboundDebounceKey,
  buildTelegramOfflineBacklogDebounceKey,
  matchesTelegramConversationDebounceKey,
} from "./bot-handlers.debounce-key.js";
import {
  buildSyntheticContext,
  buildSyntheticTextMessage,
  formatTelegramAmbientTranscriptBody,
  latestPromptContextAmbientWatermark,
  latestPromptContextMinTimestampMs,
  promptContextBoundaryOptions,
} from "./bot-handlers.message-context.js";
import type {
  TelegramMediaRuntime,
  TelegramMessagePipeline,
} from "./bot-handlers.message-pipeline.js";
import type {
  RegisterTelegramHandlerParams,
  TelegramPendingInboundTarget,
} from "./bot-handlers.types.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type {
  TelegramAmbientTranscriptWatermark,
  TelegramChannelIngressResolver,
} from "./bot-message-context.types.js";
import {
  runOutsideTelegramSpooledReplayFrame,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import {
  buildTelegramThreadParams,
  buildTelegramGroupPeerId,
  getTelegramTextParts,
  joinTelegramTextParts,
  resolveTelegramPrimaryMedia,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import { isTelegramControlLaneText } from "./sequential-key.js";
import { isTelegramSessionResetCommand } from "./telegram-ingress-supersede.js";

export type TelegramDebounceLane = "default" | "forward" | "offline-backlog";

// One multi-message forward reaches the bot as one update per message, often in later
// getUpdates responses: live Test Server bursts (2026-10-01) arrived 208-790 ms apart while
// the Gateway re-polled within 40 ms, so the quiet window must outlast one late delivery.
const FORWARD_BURST_QUIET_MS = 1_000;
export const TELEGRAM_OFFLINE_BACKLOG_COALESCE_MIN_AGE_MS = 30_000;
const OFFLINE_BACKLOG_QUIET_MS = 80;
const OFFLINE_BACKLOG_MAX_WAIT_MS = 15_000;
const OFFLINE_BACKLOG_MAX_MESSAGES = 30;
const OFFLINE_BACKLOG_MAX_CHARS = 50_000;
const OFFLINE_BACKLOG_MAX_MEDIA = 8;

const SLASH_COMMAND_PREFIX_RE = /^\/[a-z0-9_]+(?:@[a-z0-9_]+)?(?:\s|$)/i;

function hasLeadingBotCommandEntity(entities: unknown): boolean {
  return (
    Array.isArray(entities) &&
    entities.some(
      (entity) => isRecord(entity) && entity.type === "bot_command" && entity.offset === 0,
    )
  );
}

export function isTelegramBacklogCommandMessage(
  msg: Pick<Message, "entities" | "caption_entities"> & Parameters<typeof getTelegramTextParts>[0],
  botUsername?: string,
): boolean {
  const textParts = getTelegramTextParts(msg);
  if (
    hasLeadingBotCommandEntity(msg.entities) ||
    hasLeadingBotCommandEntity(msg.caption_entities) ||
    hasLeadingBotCommandEntity(textParts.entities)
  ) {
    return true;
  }
  const rawText = textParts.text;
  if (!rawText.trim()) {
    return false;
  }
  return (
    SLASH_COMMAND_PREFIX_RE.test(rawText.trimStart()) ||
    isTelegramControlLaneText({ rawText, botUsername }) ||
    isAbortRequestText(rawText, { botUsername }) ||
    isBtwRequestText(rawText, { botUsername }) ||
    isTelegramSessionResetCommand(rawText, botUsername)
  );
}

export function hasEligibleOfflineBacklogFollower(params: {
  updates: readonly unknown[];
  chatId: number | string;
  excludeMessageIds?: ReadonlySet<number>;
  botUsername?: string;
}): boolean {
  for (const update of params.updates) {
    if (!isRecord(update)) {
      return false;
    }
    const msg = update.message ?? update.channel_post;
    if (!isRecord(msg) || !isRecord(msg.chat) || msg.chat.id !== params.chatId) {
      return false;
    }
    const msgId = typeof msg.message_id === "number" ? msg.message_id : undefined;
    if (msgId !== undefined && params.excludeMessageIds?.has(msgId)) {
      continue;
    }
    if (msg.media_group_id != null) {
      return false;
    }
    const text =
      typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
    return (
      !isTelegramBacklogCommandMessage(
        {
          text: typeof msg.text === "string" ? msg.text : undefined,
          caption: typeof msg.caption === "string" ? msg.caption : undefined,
          entities: Array.isArray(msg.entities) ? (msg.entities as Message["entities"]) : undefined,
          caption_entities: Array.isArray(msg.caption_entities)
            ? (msg.caption_entities as Message["caption_entities"])
            : undefined,
        },
        params.botUsername,
      ) &&
      (text.trim().length > 0 || resolveTelegramPrimaryMedia(msg as Message) !== undefined)
    );
  }
  return false;
}

export type TelegramInboundMediaHydration =
  | { kind: "ready"; allMedia: TelegramMediaRef[] }
  | { kind: "retry"; error: unknown };

export type TelegramDebounceEntry = {
  ctx: TelegramContext;
  msg: Message;
  allMedia: TelegramMediaRef[];
  /** Deferred attachment download for a buffered forward; replaces `allMedia` at flush. */
  hydrateMedia?: (mediaRuntime: TelegramMediaRuntime) => Promise<TelegramInboundMediaHydration>;
  storeAllowFrom: string[];
  receivedAtMs: number;
  debounceKey: string | null;
  debounceLane: TelegramDebounceLane;
  senderId: string;
  botUsername?: string;
  threadSpec: TelegramThreadSpec;
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  dispatchDedupeClaims: ChannelReplayClaimHandle[];
  spooledReplayParticipant?: TelegramSpooledReplayDeferredParticipant;
  channelIngressResolvers: readonly TelegramChannelIngressResolver[];
  /** Batched messages this Stop dropped before dispatch (`CommandCancelledQueuedCount`). */
  cancelledQueuedCount?: number;
};

const spooledReplayParticipants = (entries: readonly TelegramDebounceEntry[]) =>
  entries.flatMap((entry) =>
    entry.spooledReplayParticipant ? [entry.spooledReplayParticipant] : [],
  );

export function createTelegramInboundBuffers({
  params: { cfg, accountId, bot, runtime, opts },
  message,
}: {
  params: Pick<RegisterTelegramHandlerParams, "cfg" | "accountId" | "bot" | "runtime" | "opts">;
  message: TelegramMessagePipeline;
}) {
  const {
    mergeDispatchDedupeClaims,
    releaseDispatchDedupeClaims,
    settleSpooledReplayParticipants,
    processMessageWithReplyChain,
    resolveMediaRuntime,
  } = message;
  const readConfig = createRuntimeConfigReader(cfg);
  const resolveDebounceMs = () => {
    const current = readConfig();
    const inbound = current.messages?.inbound;
    return inbound?.byChannel?.telegram === undefined && inbound?.debounceMs === undefined
      ? 300
      : resolveInboundDebounceMs({ cfg: current, channel: "telegram" });
  };
  const fragmentGapMs =
    typeof opts.testTimings?.textFragmentGapMs === "number" &&
    Number.isFinite(opts.testTimings.textFragmentGapMs)
      ? Math.max(10, Math.floor(opts.testTimings.textFragmentGapMs))
      : 1500;
  const isNearLimit = (entry: TelegramDebounceEntry) => (entry.msg.text?.length ?? 0) >= 4000;
  const resolveTelegramDebounceEntryMs = (
    entry: TelegramDebounceEntry,
    pending?: readonly TelegramDebounceEntry[],
  ): number => {
    if (entry.debounceLane === "forward") {
      return FORWARD_BURST_QUIET_MS;
    }
    if (entry.debounceLane === "offline-backlog") {
      return OFFLINE_BACKLOG_QUIET_MS;
    }
    const debounceMs = resolveDebounceMs();
    // Explicit zero disables ordinary bursts, not automatic long-paste assembly.
    return isNearLimit(entry) || (debounceMs === 0 && pending?.some(isNearLimit))
      ? Math.max(debounceMs, fragmentGapMs)
      : debounceMs;
  };
  const shouldDebounceTelegramEntry = (entry: TelegramDebounceEntry): boolean => {
    const textParts = getTelegramTextParts(entry.msg);
    if (
      hasLeadingBotCommandEntity(entry.msg.entities) ||
      hasLeadingBotCommandEntity(entry.msg.caption_entities) ||
      hasLeadingBotCommandEntity(textParts.entities)
    ) {
      return false;
    }
    if (
      entry.debounceLane === "offline-backlog" &&
      isTelegramBacklogCommandMessage(entry.msg, entry.botUsername)
    ) {
      return false;
    }
    const hasDebounceableText = shouldDebounceTextInbound({
      text: textParts.text,
      cfg: readConfig(),
      commandOptions: { botUsername: entry.botUsername },
    });
    if (entry.debounceLane === "offline-backlog") {
      return (
        hasDebounceableText ||
        entry.allMedia.length > 0 ||
        resolveTelegramPrimaryMedia(entry.msg) !== undefined
      );
    }
    if (entry.debounceLane === "forward") {
      return hasDebounceableText || resolveTelegramPrimaryMedia(entry.msg) !== undefined;
    }
    return typeof entry.msg.text === "string" && hasDebounceableText && entry.allMedia.length === 0;
  };
  const resolveTelegramDebounceLane = (msg: Message): TelegramDebounceLane =>
    msg.forward_origin ? "forward" : "default";
  const countEntryMedia = (entry: TelegramDebounceEntry): number =>
    entry.allMedia.length > 0
      ? entry.allMedia.length
      : resolveTelegramPrimaryMedia(entry.msg) !== undefined
        ? 1
        : 0;
  // Buffered forwards download after their quiet window, like album members, so a slow
  // attachment cannot split the burst. A retryable member failure retries the whole batch.
  const hydrateBufferedMedia = async (
    entries: readonly TelegramDebounceEntry[],
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
  ): Promise<TelegramDebounceEntry[]> => {
    // One budget for the whole burst, like an album.
    const mediaRuntime = resolveMediaRuntime(
      ...participants.map((participant) => participant.abortSignal),
    );
    const hydrated: TelegramDebounceEntry[] = [];
    for (const entry of entries) {
      const media = await entry.hydrateMedia?.(mediaRuntime);
      if (media?.kind === "retry") {
        releaseDispatchDedupeClaims(
          mergeDispatchDedupeClaims(...entries.map((item) => item.dispatchDedupeClaims)),
          media.error,
        );
        throw media.error;
      }
      const nextMedia = media ? media.allMedia : entry.allMedia;
      const sourceMessageId =
        typeof entry.msg.message_id === "number" ? String(entry.msg.message_id) : undefined;
      const taggedMedia = sourceMessageId
        ? nextMedia.map((item) => (item.sourceMessageId ? item : { ...item, sourceMessageId }))
        : nextMedia;
      hydrated.push(media || taggedMedia !== entry.allMedia ? { ...entry, allMedia: taggedMedia } : entry);
    }
    return hydrated;
  };
  // Items the debouncer handed to onCancel during the current cancelPending call.
  let cancelledCount = 0;
  const inboundDebouncer = createInboundDebouncer<TelegramDebounceEntry>({
    debounceMs: resolveDebounceMs(),
    maxWaitMs: (entry) =>
      entry.debounceLane === "forward"
        ? undefined
        : entry.debounceLane === "offline-backlog"
          ? OFFLINE_BACKLOG_MAX_WAIT_MS
          : fragmentGapMs * 5,
    serializeImmediate: true,
    resolveDebounceMs: resolveTelegramDebounceEntryMs,
    buildKey: (entry) => entry.debounceKey,
    shouldDebounce: shouldDebounceTelegramEntry,
    shouldHoldFlush: async (entries) => {
      const first = entries[0];
      if (!first) {
        return false;
      }
      const participant = entries.findLast(
        (entry) => entry.spooledReplayParticipant,
      )?.spooledReplayParticipant;
      const updates = (await participant?.readLaneBacklogUpdates()) ?? [];
      const excludeMessageIds = new Set(
        entries.flatMap((entry) =>
          typeof entry.msg.message_id === "number" ? [entry.msg.message_id] : [],
        ),
      );
      if (first.debounceLane === "offline-backlog") {
        return hasEligibleOfflineBacklogFollower({
          updates,
          chatId: first.msg.chat.id,
          excludeMessageIds,
          botUsername: first.botUsername,
        });
      }
      if (first.debounceLane !== "forward") {
        return false;
      }
      return updates.some((update) => {
        const msg = isRecord(update) ? (update.message ?? update.channel_post) : undefined;
        const msgId =
          isRecord(msg) && typeof msg.message_id === "number" ? msg.message_id : undefined;
        if (msgId !== undefined && excludeMessageIds.has(msgId)) {
          return false;
        }
        return (
          isRecord(msg) &&
          msg.forward_origin != null &&
          isRecord(msg.chat) &&
          msg.chat.id === first.msg.chat.id &&
          isRecord(msg.from) &&
          msg.from.id === first.msg.from?.id
        );
      });
    },
    canAppend: (entry, pending) => {
      if (entry.debounceLane !== pending[0]?.debounceLane) {
        return false;
      }
      if (entry.debounceLane === "forward") {
        return true;
      }
      if (entry.debounceLane === "offline-backlog") {
        if (isTelegramBacklogCommandMessage(entry.msg, entry.botUsername)) {
          return false;
        }
        if (pending.length >= OFFLINE_BACKLOG_MAX_MESSAGES) {
          return false;
        }
        const pendingChars = pending.reduce(
          (total, item) => total + getTelegramTextParts(item.msg).text.length,
          0,
        );
        if (pendingChars + getTelegramTextParts(entry.msg).text.length > OFFLINE_BACKLOG_MAX_CHARS) {
          return false;
        }
        const pendingMedia = pending.reduce((total, item) => total + countEntryMedia(item), 0);
        return pendingMedia + countEntryMedia(entry) <= OFFLINE_BACKLOG_MAX_MEDIA;
      }
      return (
        pending.length < 12 &&
        pending.reduce((total, item) => total + getTelegramTextParts(item.msg).text.length, 0) +
          getTelegramTextParts(entry.msg).text.length <=
          50_000
      );
    },
    // Spooled processing returns at durable turn adoption. A deferred turn already holds
    // its FIFO slot in the session lane, so it releases this sender's key: queued batches
    // and immediate items have no claim heartbeat while they wait here.
    onFlush: (bufferedEntries, createFlush) =>
      createFlush({
        dispatch: async (lifecycle) => {
          const hasExplicitParticipants = bufferedEntries.some(
            (entry) => entry.spooledReplayParticipant !== undefined,
          );
          const runDispatch = async () => {
            const liveEntries: TelegramDebounceEntry[] = [];
            const evictedEntries: TelegramDebounceEntry[] = [];
            for (const entry of bufferedEntries) {
              const participant = entry.spooledReplayParticipant;
              if (participant && (participant.abortSignal.aborted || participant.isSettled())) {
                evictedEntries.push(entry);
              } else {
                liveEntries.push(entry);
              }
            }
            if (evictedEntries.length > 0) {
              releaseDispatchDedupeClaims(
                mergeDispatchDedupeClaims(
                  ...evictedEntries.map((entry) => entry.dispatchDedupeClaims),
                ),
              );
              for (const evicted of evictedEntries) {
                const participant = evicted.spooledReplayParticipant;
                if (participant && !participant.isSettled()) {
                  participant.settle({
                    kind: "failed-retryable",
                    error:
                      participant.abortSignal.reason ??
                      new Error("telegram spooled replay participant aborted before flush"),
                  });
                }
              }
            }
            if (liveEntries.length === 0) {
              return;
            }
            const participants = spooledReplayParticipants(liveEntries);
            try {
              const entries = await hydrateBufferedMedia(liveEntries, participants);
              const first = entries[0];
              const last = entries.at(-1);
              if (!first || !last) {
                return;
              }
              const batched = entries.length > 1;
              // A channel post, callback, or combined turn is not a single authored request.
              const original = batched ? undefined : first.ctx.update?.message;
              const messages = entries.map((entry) => entry.msg);
              const textParts = batched
                ? joinTelegramTextParts(
                    messages,
                    last.debounceLane === "forward"
                      ? "\n"
                      : (previous) => ((previous.text?.length ?? 0) >= 4000 ? "" : "\n"),
                  )
                : undefined;
              const allMedia = batched
                ? entries.flatMap((entry) => entry.allMedia)
                : first.allMedia;
              const dispatchDedupeClaims = batched
                ? mergeDispatchDedupeClaims(...entries.map((entry) => entry.dispatchDedupeClaims))
                : first.dispatchDedupeClaims;
              if (textParts && !textParts.text.trim() && allMedia.length === 0) {
                releaseDispatchDedupeClaims(dispatchDedupeClaims);
                settleSpooledReplayParticipants(participants, { kind: "skipped" });
                return;
              }
              const msg = textParts
                ? {
                    ...buildSyntheticTextMessage({
                      base: first.msg,
                      text: textParts.text,
                      entities: textParts.entities,
                      date: last.msg.date ?? first.msg.date,
                    }),
                    forward_origin: undefined,
                  }
                : first.msg;
              const spooledReplayAbortSignal =
                participants.length === 1
                  ? participants[0]?.abortSignal
                  : participants.length > 1
                    ? AbortSignal.any(participants.map((participant) => participant.abortSignal))
                    : undefined;
              const result = await processMessageWithReplyChain({
                ctx: batched ? buildSyntheticContext(first.ctx, msg) : first.ctx,
                msg,
                allMedia,
                storeAllowFrom: first.storeAllowFrom,
                options: {
                  directUserMessage:
                    Boolean(original?.text) &&
                    original?.from?.is_bot === false &&
                    original.from.id > 0 &&
                    !original.sender_chat &&
                    !original.forward_origin &&
                    !original.via_bot &&
                    !original.sender_business_bot &&
                    !original.is_from_offline &&
                    !original.guest_query_id,
                  ...(batched
                    ? {
                        ...(last.msg.message_id
                          ? { messageIdOverride: String(last.msg.message_id) }
                          : {}),
                        ambientTranscriptBody: formatTelegramAmbientTranscriptBody(messages),
                        bufferedMessages: messages,
                        preparedCommandSource: textParts?.commandSource,
                      }
                    : {}),
                  receivedAtMs: first.receivedAtMs,
                  ingressBuffer:
                    batched && last.debounceLane !== "forward" ? "text-batch" : "inbound-debounce",
                  threadSpec: first.threadSpec,
                  ...promptContextBoundaryOptions(
                    latestPromptContextMinTimestampMs(
                      ...entries.map((entry) => entry.promptContextMinTimestampMs),
                    ),
                    latestPromptContextAmbientWatermark(
                      ...entries.map((entry) => entry.promptContextAmbientWatermark),
                    ),
                  ),
                  ...(participants.length > 0 ? { spooledReplay: true } : {}),
                  channelIngressResolvers: entries.flatMap(
                    (entry) => entry.channelIngressResolvers,
                  ),
                  // A Stop bypasses batching, so it is always the only entry.
                  ...(!batched && first.cancelledQueuedCount
                    ? { cancelledQueuedCount: first.cancelledQueuedCount }
                    : {}),
                },
                dispatchDedupeClaims,
                spooledReplayParticipants: participants,
                ...(spooledReplayAbortSignal ? { spooledReplayAbortSignal } : {}),
                onTurnDeferred: () => {
                  lifecycle.onDeferred();
                },
              });
              settleSpooledReplayParticipants(participants, result);
            } catch (error) {
              settleSpooledReplayParticipants(participants, { kind: "failed-retryable", error });
              throw error;
            }
          };
          await (hasExplicitParticipants
            ? runOutsideTelegramSpooledReplayFrame(runDispatch)
            : runDispatch());
        },
      }),
    onError: (error, items) => {
      const participants = spooledReplayParticipants(items);
      settleSpooledReplayParticipants(participants, { kind: "failed-retryable", error });
      runtime.error?.(danger(`telegram debounce flush failed: ${String(error)}`));
      if (participants.length > 0) {
        return;
      }
      const chatId = items[0]?.msg.chat.id;
      if (chatId != null) {
        const threadParams = buildTelegramThreadParams(items[0]?.threadSpec);
        void bot.api
          .sendMessage(
            chatId,
            "Something went wrong while processing your message. Please try again.",
            threadParams,
          )
          .catch((sendError: unknown) => {
            logVerbose(`telegram: error fallback send failed: ${String(sendError)}`);
          });
      }
    },
    onCancel: (items) => {
      cancelledCount += items.length;
      releaseDispatchDedupeClaims(
        mergeDispatchDedupeClaims(...items.map((item) => item.dispatchDedupeClaims)),
      );
      settleSpooledReplayParticipants(spooledReplayParticipants(items), { kind: "skipped" });
    },
  });

  /** Drops the sender's batched messages in this conversation and returns how many it dropped. */
  const cancelPending = ({ chatId, threadSpec, senderId }: TelegramPendingInboundTarget) => {
    if (!senderId) {
      return 0;
    }
    const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
    // cancelKey reports its dropped items to onCancel synchronously.
    cancelledCount = 0;
    inboundDebouncer.cancelKey(
      buildTelegramInboundDebounceKey({ accountId, conversationKey, senderId }),
    );
    inboundDebouncer.cancelKey(
      buildTelegramOfflineBacklogDebounceKey({ accountId, conversationKey }),
      (entry) => entry.senderId === senderId,
    );
    return cancelledCount;
  };

  const hasBufferedOfflineBacklog = (conversationKey: string): boolean =>
    inboundDebouncer.hasKey(
      buildTelegramOfflineBacklogDebounceKey({ accountId, conversationKey }),
    );

  const flushOfflineBacklog = async ({
    chatId,
    threadSpec,
  }: Pick<TelegramPendingInboundTarget, "chatId" | "threadSpec">): Promise<void> => {
    const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
    await inboundDebouncer.flushKey(
      buildTelegramOfflineBacklogDebounceKey({ accountId, conversationKey }),
    );
  };

  const flushConversationPending = async ({
    chatId,
    threadSpec,
  }: Pick<TelegramPendingInboundTarget, "chatId" | "threadSpec">): Promise<void> => {
    const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
    await inboundDebouncer.flushKeysMatching((key) =>
      matchesTelegramConversationDebounceKey({ accountId, conversationKey, key }),
    );
  };

  return {
    cancelPending,
    flushConversationPending,
    flushOfflineBacklog,
    hasBufferedOfflineBacklog,
    resolveDebounceMs,
    inboundDebouncer,
    resolveTelegramDebounceLane,
  };
}
