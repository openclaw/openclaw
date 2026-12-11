import type { Message } from "grammy/types";
import { firstDefined, isSenderIdAllowed } from "openclaw/plugin-sdk/allow-from";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import { kindFromMime } from "openclaw/plugin-sdk/media-runtime";
import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createSubsystemLogger, danger } from "openclaw/plugin-sdk/runtime-env";
import { evaluateSupplementalContextVisibility } from "openclaw/plugin-sdk/security-runtime";
import { expandTelegramAllowFromWithAccessGroups } from "./access-groups.js";
import { resolveTelegramAccount, resolveTelegramMediaRuntimeOptions } from "./accounts.js";
import { normalizeAllowFrom } from "./bot-access.js";
import { isPermanentTelegramMediaHydrationError } from "./bot-handlers.media.js";
import {
  createTelegramMessageContextRuntime,
  createTelegramMessageSessionRuntime,
  resolveRetainedTelegramMedia,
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
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import {
  describeReplyTarget,
  resolveTelegramMessageThreadSpec,
  resolveTelegramPrimaryMedia,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { selectTelegramSenderMediaMessageIds } from "./group-history-window.js";
import type { TelegramCachedMessageNode, TelegramReplyChainEntry } from "./message-cache-codec.js";
import {
  claimTelegramMessageDispatchReplay,
  commitTelegramMessageDispatchReplay,
  createTelegramMessageDispatchReplayGuard,
  releaseTelegramMessageDispatchReplay,
} from "./message-dispatch-dedupe.js";
import { resolveTelegramPromptMediaPath } from "./prompt-media-path.js";

// The child file logger never reaches stdout, where container operators look.
const mediaLog = createSubsystemLogger("telegram/media");

const SENDER_MEDIA_MAX_AGE_MS = 2 * 60_000;
const SENDER_MEDIA_LIMIT = 4;
const MAX_HISTORY_CONTEXT_MEDIA_HYDRATIONS = 3;
const MAX_FAILED_MEDIA_HYDRATION_KEYS = 1_024;
const TRANSIENT_MEDIA_HYDRATION_COOLDOWN_MS = 60_000;
const MAX_TRANSIENT_MEDIA_HYDRATION_COOLDOWN_MS = 5 * 60_000;
// Two batches (attachments, then reply-chain media) fit inside the 5 min adoption watchdog.
const TELEGRAM_MEDIA_BATCH_BUDGET_MS = 2 * 60_000;

function createMediaBatchBudget(): AbortSignal {
  const budget = new AbortController();
  // Never cleared: the batch has no end hook, and an unref'd timer outliving it is harmless.
  setTimeout(
    () => budget.abort(new Error("Telegram media budget for this message ran out")),
    TELEGRAM_MEDIA_BATCH_BUDGET_MS,
  ).unref?.();
  return budget.signal;
}

export function createTelegramMessagePipeline({
  cfg,
  accountId,
  ownerAgentId,
  bot,
  opts,
  telegramTransport,
  runtime,
  mediaMaxBytes,
  telegramCfg,
  resolveGroupRequireMention,
  resolveTelegramGroupConfig,
  processMessage,
}: RegisterTelegramHandlerParams) {
  const { token } = opts;
  const mediaRuntimeOptions = resolveTelegramMediaRuntimeOptions({
    cfg,
    accountId,
    token,
    transport: telegramTransport,
  });
  // Resolve the ALS owner at operation time; buffered callers retain ownership
  // after that frame ends by passing their participant signals explicitly.
  // Each runtime carries one budget shared by every fetch it serves. Inbound media is
  // fetched before the update is adopted, and the ingress drain retries an update that
  // has not been adopted after 5 min: that retry holds every later message in the chat.
  // A batch (an album, a forwarded burst, one message's reply chain) therefore shares one
  // budget, and the attachment fetch plus the reply-chain fetch stay inside the watchdog.
  const resolveMediaRuntime = (...explicitSignals: AbortSignal[]) => {
    const abortSignals = [
      opts.mediaAbortSignal,
      opts.fetchAbortSignal,
      getTelegramSpooledReplayLifecycle()?.abortSignal,
      ...explicitSignals,
    ].filter((signal): signal is AbortSignal => signal !== undefined);
    return {
      ...mediaRuntimeOptions,
      abortSignal: abortSignals.length > 1 ? AbortSignal.any(abortSignals) : abortSignals[0],
      budget: createMediaBatchBudget(),
    };
  };
  type FailedMediaHydrationEntry =
    | { kind: "permanent" }
    | { kind: "transient"; retryAtMs: number; attempts: number };
  const failedMediaHydrationStates = new Map<string, FailedMediaHydrationEntry>();
  const buildFailedMediaKeys = (params: {
    chatId: number | string;
    messageId?: string;
    fileUniqueId?: string;
  }): string[] => {
    const keys: string[] = [];
    if (params.messageId) {
      keys.push(`msg:${String(params.chatId)}:${params.messageId}`);
    }
    if (params.fileUniqueId) {
      keys.push(`file:${params.fileUniqueId}`);
    }
    return keys;
  };
  const setFailedMediaHydrationState = (key: string, entry: FailedMediaHydrationEntry): void => {
    if (failedMediaHydrationStates.has(key)) {
      failedMediaHydrationStates.delete(key);
    } else if (failedMediaHydrationStates.size >= MAX_FAILED_MEDIA_HYDRATION_KEYS) {
      const oldestKey = failedMediaHydrationStates.keys().next().value;
      if (oldestKey !== undefined) {
        failedMediaHydrationStates.delete(oldestKey);
      }
    }
    failedMediaHydrationStates.set(key, entry);
  };
  const markMediaHydrationFailed = (params: {
    chatId: number | string;
    messageId?: string;
    fileUniqueId?: string;
    error?: unknown;
    permanent?: boolean;
  }): void => {
    const permanent =
      params.permanent === true || isPermanentTelegramMediaHydrationError(params.error);
    const now = Date.now();
    for (const key of buildFailedMediaKeys(params)) {
      const existing = failedMediaHydrationStates.get(key);
      if (permanent || existing?.kind === "permanent") {
        setFailedMediaHydrationState(key, { kind: "permanent" });
        continue;
      }
      const attempts = (existing?.kind === "transient" ? existing.attempts : 0) + 1;
      const cooldownMs = Math.min(
        MAX_TRANSIENT_MEDIA_HYDRATION_COOLDOWN_MS,
        TRANSIENT_MEDIA_HYDRATION_COOLDOWN_MS * 2 ** (attempts - 1),
      );
      setFailedMediaHydrationState(key, {
        kind: "transient",
        retryAtMs: now + cooldownMs,
        attempts,
      });
    }
  };
  const clearMediaHydrationFailed = (params: {
    chatId: number | string;
    messageId?: string;
    fileUniqueId?: string;
  }): void => {
    for (const key of buildFailedMediaKeys(params)) {
      failedMediaHydrationStates.delete(key);
    }
  };
  const wasMediaHydrationFailed = (params: {
    chatId: number | string;
    messageId?: string;
    fileUniqueId?: string;
  }): boolean => {
    const now = Date.now();
    return buildFailedMediaKeys(params).some((key) => {
      const entry = failedMediaHydrationStates.get(key);
      return entry !== undefined && (entry.kind === "permanent" || now < entry.retryAtMs);
    });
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
    isHistoryNodeAllowed,
    buildPromptContextForMessage,
  } = createTelegramMessageContextRuntime({
    cfg,
    accountId,
    ownerAgentId,
    mediaMaxBytes,
    opts,
    telegramCfg,
  });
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
    /** Every turn carries its sender's ingress resolution; the host binds it to the context. */
    options: TelegramMessageContextOptions &
      Required<Pick<TelegramMessageContextOptions, "channelIngressResolvers">>;
    dispatchDedupeClaims?: ChannelReplayClaimHandle[];
    spooledReplayParticipants?: readonly TelegramSpooledReplayDeferredParticipant[];
    spooledReplayAbortSignal?: AbortSignal;
    onTurnDeferred?: () => void;
  }): Promise<TelegramMessageProcessingResult> => {
    let dispatchDedupeCommitted = false;
    let spooledReplayFinalResult: TelegramMessageProcessingResult | undefined;
    let spooledReplayFinalization: Promise<TelegramMessageProcessingResult> | undefined;
    // Callback-submit retries also set options.spooledReplay without durable ingress.
    // Media aborts retry only when the update frame or a buffered participant owns replay.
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
          // Do not cache or settle a durable-adoption failure. Deferred queue
          // ownership retries this callback with the same spool participants.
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
      // One assembled turn owns one config identity. Reloading below this point
      // can validate a model pin against a different allowlist than dispatch uses.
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
      // Only downloaded current media claims its source; an unavailable attachment
      // must still allow a replied-to copy to hydrate.
      const seenFileUniqueIds = new Set(
        params.allMedia.flatMap((media) =>
          media.fileUniqueId && !media.unavailable ? [media.fileUniqueId] : [],
        ),
      );
      const hydrateMediaWithOutcome = async (
        sourceMessage: Parameters<typeof resolveMedia>[0]["ctx"]["message"],
        replyFileId: string,
        node?: TelegramCachedMessageNode,
      ): Promise<{ media?: TelegramMediaRef; permanentFailure?: boolean; error?: unknown }> => {
        try {
          mediaRuntime.abortSignal?.throwIfAborted();
          const retainedMedia = resolveRetainedTelegramMedia({
            media: node?.resolvedMedia,
            sourceMessage,
            maxBytes: mediaMaxBytes,
            ttlHours: cfg.attachments?.ttlHours,
          });
          if (retainedMedia) {
            return { media: retainedMedia };
          }
          const media = await resolveMedia({
            ctx: {
              message: sourceMessage,
              me: replyCtx.me,
              getFile: async (signal) => await bot.api.getFile(replyFileId, signal),
            },
            maxBytes: mediaMaxBytes,
            ...mediaRuntime,
          });
          if (!media) {
            return { permanentFailure: true };
          }
          const mediaRef: TelegramMediaRef = {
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
          clearMediaHydrationFailed({
            chatId: sourceMessage.chat.id,
            messageId:
              node?.messageId ??
              (typeof sourceMessage.message_id === "number"
                ? String(sourceMessage.message_id)
                : undefined),
            fileUniqueId:
              media.fileUniqueId ??
              resolveTelegramPrimaryMedia(sourceMessage)?.fileRef.file_unique_id,
          });
          return { media: mediaRef };
        } catch (err) {
          // Only durable ingress can replay a reply-media abort. Live polling must
          // preserve the current text instead of acknowledging it without dispatch.
          if (mediaRuntime.abortSignal?.aborted && durableMediaReplay) {
            recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: err });
            throw err;
          }
          mediaLog.warn(`reply media fetch failed: ${String(err)}`, {
            chatId: replyCtx.message.chat.id,
          });
          return { error: err };
        }
      };
      const hydrateMedia = async (
        sourceMessage: Parameters<typeof resolveMedia>[0]["ctx"]["message"],
        replyFileId: string,
        node?: TelegramCachedMessageNode,
      ): Promise<TelegramMediaRef | undefined> =>
        (await hydrateMediaWithOutcome(sourceMessage, replyFileId, node)).media;
      for (const [index, node] of replyChainNodes.entries()) {
        const replyPrimaryMedia = resolveTelegramPrimaryMedia(node.sourceMessage);
        const replyFileId = replyPrimaryMedia?.fileRef.file_id;
        const replyFileUniqueId =
          node.resolvedMedia?.fileUniqueId ?? replyPrimaryMedia?.fileRef.file_unique_id;
        let mediaRef: TelegramMediaRef | undefined;
        if (
          replyFileId &&
          (!replyFileUniqueId || !seenFileUniqueIds.has(replyFileUniqueId)) &&
          (await shouldHydrateReplyMedia(node, index))
        ) {
          const outcome = await hydrateMediaWithOutcome(node.sourceMessage, replyFileId, node);
          if (outcome.media) {
            mediaRef = outcome.media;
          } else {
            markMediaHydrationFailed({
              chatId: node.sourceMessage.chat.id,
              messageId: node.messageId,
              fileUniqueId: replyPrimaryMedia?.fileRef.file_unique_id,
              ...(outcome.error !== undefined
                ? { error: outcome.error }
                : { permanent: outcome.permanentFailure }),
            });
          }
        }
        if (mediaRef) {
          replyMedia.push(mediaRef);
          if (mediaRef.fileUniqueId) {
            seenFileUniqueIds.add(mediaRef.fileUniqueId);
          }
        }
        replyChain.push(toReplyChainEntry(node, replyCtx, mediaRef));
      }
      // An explicit external reply belongs to this turn, not to the current chat's cache.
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
        // Stored kinds are typed non-unknown; MIME inference fills gaps and
        // collapses an "unknown" inference to document for this deliverable-only surface.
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
      const currentTurnMessageIds = new Set<string>();
      if (currentMessageId) {
        currentTurnMessageIds.add(currentMessageId);
      }
      for (const media of params.allMedia) {
        if (media.sourceMessageId) {
          currentTurnMessageIds.add(media.sourceMessageId);
        }
      }
      for (const bufferedMessage of params.options?.bufferedMessages ?? []) {
        if (typeof bufferedMessage.message_id === "number") {
          currentTurnMessageIds.add(String(bufferedMessage.message_id));
        }
      }
      const hydrateConversationContextMedia = async (
        nodes: readonly TelegramCachedMessageNode[],
      ): Promise<ReadonlyMap<string, TelegramMediaRef>> => {
        const hydrated = new Map<string, TelegramMediaRef>();
        const groupRequiresMention = isGroupConversation
          ? Boolean(
              firstDefined(
                topicConfig?.requireMention,
                groupConfig?.requireMention,
                resolveGroupRequireMention(params.msg.chat.id, runtimeCfg),
              ),
            )
          : false;
        let hydratedCount = 0;
        let hydrationAttemptCount = 0;
        for (const node of nodes.toReversed()) {
          if (
            hydratedCount >= MAX_HISTORY_CONTEXT_MEDIA_HYDRATIONS ||
            hydrationAttemptCount >= MAX_HISTORY_CONTEXT_MEDIA_HYDRATIONS
          ) {
            break;
          }
          if (!node.messageId || !node.mediaRef?.startsWith("telegram:file/")) {
            continue;
          }
          if (currentTurnMessageIds.has(node.messageId)) {
            continue;
          }
          if (
            params.options?.promptContextMinTimestampMs !== undefined &&
            (node.timestamp === undefined || node.timestamp < params.options.promptContextMinTimestampMs)
          ) {
            continue;
          }
          const primary = resolveTelegramPrimaryMedia(node.sourceMessage);
          const fileId = primary?.fileRef.file_id;
          if (!primary || !fileId) {
            continue;
          }
          const uniqueId = primary.fileRef.file_unique_id;
          if (
            wasMediaHydrationFailed({
              chatId: node.sourceMessage.chat.id,
              messageId: node.messageId,
              fileUniqueId: uniqueId,
            })
          ) {
            continue;
          }
          if (isGroupConversation && groupRequiresMention && primary.kind === "image") {
            continue;
          }
          if (isGroupConversation) {
            const historyAllowed = await isHistoryNodeAllowed({
              cfg: runtimeCfg,
              chatId: params.msg.chat.id,
              threadId: scopedThreadId,
              botUserId: replyCtx.me?.id,
              node,
            });
            if (!historyAllowed || !(await shouldHydrateReplyMedia(node, 1))) {
              continue;
            }
          }
          let mediaRef: TelegramMediaRef | undefined;
          if (uniqueId && seenFileUniqueIds.has(uniqueId)) {
            mediaRef = [...params.allMedia, ...replyMedia].find(
              (candidate) => candidate.fileUniqueId === uniqueId && candidate.path,
            );
          } else {
            hydrationAttemptCount += 1;
            const outcome = await hydrateMediaWithOutcome(node.sourceMessage, fileId, node);
            mediaRef = outcome.media;
            if (mediaRef) {
              hydratedCount += 1;
              if (mediaRef.fileUniqueId) {
                seenFileUniqueIds.add(mediaRef.fileUniqueId);
              }
            } else {
              markMediaHydrationFailed({
                chatId: node.sourceMessage.chat.id,
                messageId: node.messageId,
                fileUniqueId: uniqueId,
                ...(outcome.error !== undefined
                  ? { error: outcome.error }
                  : { permanent: outcome.permanentFailure }),
              });
            }
          }
          let promptMediaPath = mediaRef?.path
            ? resolveTelegramPromptMediaPath(mediaRef.path)
            : undefined;
          if (!promptMediaPath && mediaRef) {
            const refreshed = await getCachedMessage(node.sourceMessage.chat.id, node.messageId);
            const retained = resolveRetainedTelegramMedia({
              media: refreshed?.resolvedMedia,
              sourceMessage: node.sourceMessage,
              maxBytes: mediaMaxBytes,
              ttlHours: cfg.attachments?.ttlHours,
            });
            if (retained?.path) {
              promptMediaPath = resolveTelegramPromptMediaPath(retained.path);
            }
          }
          if (mediaRef && promptMediaPath) {
            const normalized = { ...mediaRef, path: promptMediaPath };
            hydrated.set(node.messageId, normalized);
            promptContextMediaByMessageId.set(node.messageId, normalized);
          }
        }
        return hydrated;
      };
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
          hydrateConversationContextMedia,
        );
      const promptContext = await buildPromptContext();
      // "Photo, then @bot in a separate message": the photo skipped download as
      // unaddressed group media. Context calls this only after the mention gate.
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
    markMediaHydrationFailed,
    clearMediaHydrationFailed,
    processMessageWithReplyChain,
  };
}

export type TelegramMessagePipeline = ReturnType<typeof createTelegramMessagePipeline>;
export type TelegramMediaRuntime = ReturnType<TelegramMessagePipeline["resolveMediaRuntime"]>;
