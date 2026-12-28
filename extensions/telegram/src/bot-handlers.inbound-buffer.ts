import type { Message } from "grammy/types";
import { shouldDebounceTextInbound } from "openclaw/plugin-sdk/channel-inbound";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { buildTelegramInboundDebounceKey } from "./bot-handlers.debounce-key.js";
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
  TelegramBufferedCommandContext,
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
import type { TelegramSpooledReplayDeferredParticipant } from "./bot-processing-outcome.js";
import {
  buildTelegramThreadParams,
  buildTelegramGroupPeerId,
  getTelegramTextParts,
  joinTelegramTextParts,
  resolveTelegramPrimaryMedia,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";

type TelegramDebounceLane = "default" | "forward";

const FORWARD_BURST_QUIET_MS = 1_000;
const FORWARD_BURST_MAX_WAIT_MS = FORWARD_BURST_QUIET_MS * 5;

export type TelegramInboundMediaHydration =
  | { kind: "ready"; allMedia: TelegramMediaRef[] }
  | { kind: "retry"; error: unknown };

export type TelegramDebounceEntry = {
  commandContext: TelegramBufferedCommandContext;
  ctx: TelegramContext;
  msg: Message;
  allMedia: TelegramMediaRef[];
  hydrateMedia?: (mediaRuntime: TelegramMediaRuntime) => Promise<TelegramInboundMediaHydration>;
  storeAllowFrom: string[];
  receivedAtMs: number;
  debounceKey: string | null;
  debounceLane: TelegramDebounceLane;
  botUsername?: string;
  threadSpec: TelegramThreadSpec;
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  dispatchDedupeClaims: ChannelReplayClaimHandle[];
  spooledReplayParticipant?: TelegramSpooledReplayDeferredParticipant;
  channelIngressResolvers: readonly TelegramChannelIngressResolver[];
  cancelledQueuedCount?: number;
};

const spooledReplayParticipants = (entries: readonly TelegramDebounceEntry[]) =>
  entries.flatMap((entry) =>
    entry.spooledReplayParticipant ? [entry.spooledReplayParticipant] : [],
  );

function readQueuedContentLength(msg: Record<string, unknown>): number | undefined {
  const text = [msg.text, msg.caption].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (text !== undefined) {
    return text.length;
  }
  const buffered = [
    msg.photo,
    msg.video,
    msg.video_note,
    msg.document,
    msg.animation,
    msg.audio,
    msg.voice,
    msg.sticker,
    msg.contact,
    msg.poll,
  ].some((value) => isRecord(value) || Array.isArray(value));
  return buffered ? 0 : undefined;
}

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
    refreshBufferedMessages,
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
  const textStartedAt = new WeakMap<TelegramDebounceEntry, number>();
  const textDeadlineMs = () => Math.max(fragmentGapMs * 5, resolveDebounceMs());
  const resolveTelegramDebounceEntryMs = (
    entry: TelegramDebounceEntry,
    pending?: readonly TelegramDebounceEntry[],
  ): number => {
    const collecting = !pending && joinedBatches.get(entry.debounceKey ?? "");
    if (collecting) {
      collecting.superseded = true;
    }
    if (entry.debounceLane === "forward") {
      return FORWARD_BURST_QUIET_MS;
    }
    const debounceMs = resolveDebounceMs();
    const quietMs =
      isNearLimit(entry) || (debounceMs === 0 && pending?.some(isNearLimit))
        ? Math.max(debounceMs, fragmentGapMs)
        : debounceMs;
    const first = pending?.[0];
    if (!first) {
      textStartedAt.set(entry, performance.now());
      return quietMs;
    }
    const startedAt = textStartedAt.get(first);
    if (startedAt === undefined) {
      return quietMs;
    }
    textStartedAt.set(entry, startedAt);
    if (quietMs <= 0) {
      return quietMs;
    }
    const textDeadlineAt = startedAt + textDeadlineMs();
    return Math.max(1, Math.min(quietMs, textDeadlineAt - performance.now()));
  };
  const sentWithinTextWindow = (text: Message, forwardDate: number) =>
    forwardDate >= text.date && (forwardDate - text.date) * 1_000 < resolveDebounceMs() + 1_000;
  const shouldDebounceTelegramEntry = (entry: TelegramDebounceEntry): boolean => {
    const textParts = getTelegramTextParts(entry.msg);
    if (entry.debounceLane === "forward") {
      // Forwarded text is content, so a forwarded command stays in its burst.
      return Boolean(textParts.text.trim()) || resolveTelegramPrimaryMedia(entry.msg) !== undefined;
    }
    if (textParts.entities.some((entity) => entity.type === "bot_command" && entity.offset === 0)) {
      return false;
    }
    const hasDebounceableText = shouldDebounceTextInbound({
      text: textParts.text,
      cfg: readConfig(),
      commandOptions: { botUsername: entry.botUsername },
    });
    return typeof entry.msg.text === "string" && hasDebounceableText && entry.allMedia.length === 0;
  };
  const resolveTelegramDebounceLane = (msg: Message): TelegramDebounceLane =>
    msg.forward_origin ? "forward" : "default";
  const hydrateBufferedMedia = async (
    entries: readonly TelegramDebounceEntry[],
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
  ): Promise<TelegramDebounceEntry[]> => {
    using mediaRuntime = resolveMediaRuntime(
      ...participants.map((participant) => participant.abortSignal),
    );
    const hydrated: TelegramDebounceEntry[] = [];
    for (const entry of entries) {
      const media = await entry.hydrateMedia?.(mediaRuntime);
      if (media?.kind === "retry") {
        throw media.error;
      }
      hydrated.push(media ? { ...entry, allMedia: media.allMedia } : entry);
    }
    return hydrated;
  };
  const updateIdOf = (entry: TelegramDebounceEntry) => entry.ctx.update?.update_id ?? 0;
  type JoinedBatch = {
    live: Set<TelegramDebounceEntry>;
    superseded: boolean;
    done: Promise<void>;
    release: () => void;
  };
  const joinedBatchOf = new WeakMap<TelegramDebounceEntry, JoinedBatch>();
  const joinedBatches = new Map<string, JoinedBatch>();
  const findJoinedBatch = (entries: readonly TelegramDebounceEntry[]) =>
    entries.map((entry) => joinedBatchOf.get(entry)).find((batch) => batch !== undefined);
  const createJoinedBatch = (key: string): JoinedBatch => {
    let resolve = () => {};
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    const batch: JoinedBatch = {
      live: new Set(),
      superseded: false,
      done,
      release: () => {
        if (joinedBatches.get(key) === batch) {
          joinedBatches.delete(key);
        }
        resolve();
      },
    };
    return batch;
  };
  const quietClosed = new WeakSet<TelegramDebounceEntry>();
  const fitsBatch = (pending: readonly TelegramDebounceEntry[], textLength: number) =>
    pending.length < 12 &&
    pending.reduce((total, item) => total + getTelegramTextParts(item.msg).text.length, 0) +
      textLength <=
      50_000;
  const followsTypedText = (pending: readonly TelegramDebounceEntry[], forwardDate: number) => {
    const typed = pending.findLast((item) => item.debounceLane === "default");
    return !typed || forwardDate >= typed.msg.date;
  };
  let cancelledCount = 0;
  const inboundDebouncer = createInboundDebouncer<TelegramDebounceEntry>({
    debounceMs: resolveDebounceMs(),
    maxWaitMs: (entry) =>
      entry.debounceLane === "forward"
        ? FORWARD_BURST_MAX_WAIT_MS
        : Math.max(fragmentGapMs * 5, resolveDebounceMs() + FORWARD_BURST_QUIET_MS),
    resolveAppendMaxWaitMs: (entry, pending) => {
      const joins = entry.debounceLane === "forward" && pending.at(-1)?.debounceLane === "default";
      const key = entry.debounceKey;
      const existing = findJoinedBatch(pending);
      if (key && (existing || joins)) {
        const batch = existing ?? createJoinedBatch(key);
        for (const item of [...pending, entry]) {
          joinedBatchOf.set(item, batch);
          batch.live.add(item);
        }
        joinedBatches.set(key, batch);
      }
      return joins ? FORWARD_BURST_MAX_WAIT_MS : undefined;
    },
    serializeImmediate: true,
    resolveDebounceMs: resolveTelegramDebounceEntryMs,
    buildKey: (entry) => entry.debounceKey,
    shouldDebounce: shouldDebounceTelegramEntry,
    shouldHoldFlush: async (entries) => {
      const first = entries[0];
      const last = entries.at(-1);
      if (!first || !last) {
        return false;
      }
      const forwardPending = last.debounceLane === "forward";
      if (!forwardPending && entries.some(isNearLimit)) {
        return false;
      }
      if (!forwardPending) {
        quietClosed.add(last);
      }
      const participant = entries.findLast(
        (entry) => entry.spooledReplayParticipant,
      )?.spooledReplayParticipant;
      const updates = (await participant?.readLaneBacklogUpdates()) ?? [];
      const next = updates
        .map((update) => (isRecord(update) ? (update.message ?? update.channel_post) : undefined))
        .find(
          (msg) =>
            isRecord(msg) &&
            isRecord(msg.chat) &&
            msg.chat.id === first.msg.chat.id &&
            isRecord(msg.from) &&
            msg.from.id === first.msg.from?.id,
        );
      if (!isRecord(next) || next.forward_origin == null || next.media_group_id != null) {
        return false;
      }
      const textLength = readQueuedContentLength(next);
      if (textLength === undefined || typeof next.date !== "number") {
        return false;
      }
      const mixed = entries.some((entry) => entry.debounceLane === "default");
      if (mixed && !(fitsBatch(entries, textLength) && followsTypedText(entries, next.date))) {
        return false;
      }
      return forwardPending || sentWithinTextWindow(last.msg, next.date);
    },
    canAppend: (entry, pending) => {
      const previous = pending.at(-1);
      const followsForward = previous?.debounceLane === "forward";
      const withinLimits = () => fitsBatch(pending, getTelegramTextParts(entry.msg).text.length);
      if (entry.debounceLane === "forward") {
        if (followsForward) {
          return (
            !pending.some((item) => item.debounceLane === "default") ||
            (followsTypedText(pending, entry.msg.date) && withinLimits())
          );
        }
        return (
          !pending.some(isNearLimit) &&
          previous !== undefined &&
          sentWithinTextWindow(previous.msg, entry.msg.date) &&
          withinLimits()
        );
      }
      const startedAt = pending[0] && textStartedAt.get(pending[0]);
      return (
        !followsForward &&
        !(previous && quietClosed.has(previous)) &&
        (startedAt === undefined || performance.now() - startedAt < textDeadlineMs()) &&
        withinLimits()
      );
    },
    onFlush: (bufferedEntries, createFlush) => {
      const flush = createFlush({
        dispatch: async (lifecycle) => {
          const participants = spooledReplayParticipants(bufferedEntries);
          try {
            const assembleText = (messages: readonly Message[]) =>
              joinTelegramTextParts(
                messages,
                bufferedEntries.at(-1)?.debounceLane === "forward"
                  ? "\n"
                  : (previous) => {
                      const previousEntry = bufferedEntries.find(
                        (entry) => entry.msg.message_id === previous.message_id,
                      );
                      return previousEntry && isNearLimit(previousEntry) ? "" : "\n";
                    },
              );
            const refreshed = await refreshBufferedMessages(
              bufferedEntries,
              bufferedEntries[0]?.commandContext,
              assembleText,
            );
            const entries = await hydrateBufferedMedia(refreshed, participants);
            const first = entries[0];
            const last = entries.at(-1);
            if (!first || !last) {
              return;
            }
            const batched = entries.length > 1;
            const original = batched ? undefined : first.ctx.update?.message;
            const messages = entries.map((entry) => entry.msg);
            const textParts = batched ? assembleText(messages) : undefined;
            const allMedia = batched ? entries.flatMap((entry) => entry.allMedia) : first.allMedia;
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
                channelIngressResolvers: entries.flatMap((entry) => entry.channelIngressResolvers),
                ...(!batched && first.cancelledQueuedCount
                  ? { cancelledQueuedCount: first.cancelledQueuedCount }
                  : {}),
              },
              dispatchDedupeClaims,
              spooledReplayParticipants: participants,
              onTurnDeferred: () => {
                lifecycle.onDeferred();
              },
            });
            settleSpooledReplayParticipants(participants, result);
          } catch (error) {
            settleSpooledReplayParticipants(participants, { kind: "failed-retryable", error });
            throw error;
          }
        },
      });
      const joined = findJoinedBatch(bufferedEntries);
      if (joined) {
        void flush.admission.catch(() => undefined).then(joined.release);
      }
      return flush;
    },
    onError: (error, items) => {
      releaseDispatchDedupeClaims(
        mergeDispatchDedupeClaims(...items.map((item) => item.dispatchDedupeClaims)),
        error,
      );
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
      for (const item of items) {
        const joined = joinedBatchOf.get(item);
        if (joined?.live.delete(item) && joined.live.size === 0) {
          joined.release();
        }
      }
      cancelledCount += items.length;
      releaseDispatchDedupeClaims(
        mergeDispatchDedupeClaims(...items.map((item) => item.dispatchDedupeClaims)),
      );
      settleSpooledReplayParticipants(spooledReplayParticipants(items), { kind: "skipped" });
    },
  });

  const cancelPending = ({
    chatId,
    threadSpec,
    senderId,
    stopUpdateId,
  }: TelegramPendingInboundTarget) => {
    if (!senderId) {
      return 0;
    }
    const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
    cancelledCount = 0;
    let lastCancelled: TelegramDebounceEntry | undefined;
    inboundDebouncer.cancelKeyWhere(
      buildTelegramInboundDebounceKey({ accountId, conversationKey, senderId }),
      (entry) => {
        const continuesCancelled =
          lastCancelled !== undefined &&
          isNearLimit(lastCancelled) &&
          lastCancelled.debounceLane === "default" &&
          entry.debounceLane === "default" &&
          entry.msg.message_id === lastCancelled.msg.message_id + 1 &&
          entry.msg.date - lastCancelled.msg.date <= 1;
        if (updateIdOf(entry) > (stopUpdateId ?? Infinity) && !continuesCancelled) {
          return false;
        }
        lastCancelled = entry;
        return true;
      },
    );
    return cancelledCount;
  };

  const waitForJoinedTextAhead = ({
    chatId,
    threadSpec,
    senderId,
  }: Omit<TelegramPendingInboundTarget, "stopUpdateId">): Promise<void> | undefined => {
    if (!senderId) {
      return undefined;
    }
    const conversationKey = buildTelegramGroupPeerId(chatId, threadSpec);
    const key = buildTelegramInboundDebounceKey({ accountId, conversationKey, senderId });
    const joined = joinedBatches.get(key);
    if (joined && !joined.superseded) {
      void inboundDebouncer.flushKey(key);
    }
    return joined?.done;
  };

  return {
    cancelPending,
    waitForJoinedTextAhead,
    inboundDebouncer,
    resolveTelegramDebounceLane,
  };
}
