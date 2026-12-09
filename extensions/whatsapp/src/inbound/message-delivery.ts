import {
  WAMessageStubType,
  type AnyMessageContent,
  type MiscMessageGenerationOptions,
  type WAMessage,
  type WASocket,
} from "baileys";
import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { resolveInboundDebounceMs } from "openclaw/plugin-sdk/channel-inbound-debounce";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getChildLogger } from "openclaw/plugin-sdk/logging-core";
import { parseStrictFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { maybeResolveWhatsAppApprovalReaction } from "../approval-reactions.js";
import { logWhatsAppVerbose } from "../auto-reply/loggers.js";
import { warnWhatsAppGroupNotRegistered } from "../auto-reply/monitor/group-registry-warning.js";
import { identitiesOverlap, resolveComparableIdentity } from "../identity.js";
import { addWhatsAppImagePreviewFields } from "../image-preview.js";
import { resolveWhatsAppInboundPolicy } from "../inbound-policy.js";
import { cacheInboundMessageMeta } from "../quoted-message.js";
import { formatError } from "../session.js";
import {
  createWhatsAppDurableInboundQueue,
  createWhatsAppDurableInboundMessageId,
  createWhatsAppIngressMonitor,
  type WhatsAppDurableInboundQueue,
  type WhatsAppIngressAdmission,
  type WhatsAppIngressLifecycle,
  type WhatsAppReadReceiptTarget,
} from "./durable-receive.js";
import type { WhatsAppGroupMetadataCacheOwner } from "./group-metadata-cache.js";
import {
  createWhatsAppInboundMessageDebouncer,
  type WhatsAppQueuedInboundMessage,
} from "./message-debounce.js";
import { enrichWhatsAppInboundMessage } from "./message-enrichment.js";
import {
  createWhatsAppInboundMessageNormalizer,
  type WhatsAppNormalizedInboundMessage,
} from "./message-normalization.js";
import { addWhatsAppOutboundMentionsToContent } from "./outbound-mentions.js";
import { normalizeWhatsAppSendResult } from "./send-result.js";
import type { WhatsAppAttachedSocketSession } from "./socket-session.js";
import { listenForStartupUpserts } from "./startup-upserts.js";
import type { WebInboundCallbackMessage } from "./types.js";

const INBOUND_CLOSE_DRAIN_TIMEOUT_MS = 5_000;
const WHATSAPP_INGRESS_DRAIN_INTERVAL_MS = 1_000;
export const WHATSAPP_APPEND_REPLY_MAX_AGE_MS = 20 * 60_000;

function parseWhatsAppTimestampSeconds(value: unknown): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value === "string") {
    return parseStrictFiniteNumber(value);
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function recordAcceptedInboundActivity(accountId: string): void {
  recordChannelActivity({
    channel: "whatsapp",
    accountId,
    direction: "inbound",
  });
}

type WhatsAppMessageDeliveryOptions = {
  cfg: OpenClawConfig;
  loadConfig?: () => OpenClawConfig;
  verbose: boolean;
  accountId: string;
  authDir: string;
  sock: WASocket;
  socketSession: WhatsAppAttachedSocketSession;
  groupMetadata: WhatsAppGroupMetadataCacheOwner;
  onMessage: (msg: WebInboundCallbackMessage) => Promise<void>;
  mediaMaxMb?: number;
  /** Send read receipts for incoming messages (default true). */
  sendReadReceipts?: boolean;
  /** Debounce window (ms) for batching rapid consecutive messages from the same sender (0 to disable). */
  debounceMs?: number;
  /** Maximum offline append age for established sessions. */
  appendReplyMaxAgeMs?: number;
  shouldDebounce?: (msg: WebInboundCallbackMessage) => boolean;
  onPendingWorkChanged?: (pendingWorkCount: number, at?: number) => void;
  durableInboundQueue?: WhatsAppDurableInboundQueue;
};

export function createWhatsAppMessageDeliveryCoordinator(options: WhatsAppMessageDeliveryOptions) {
  const inboundLogger = getChildLogger({ module: "web-inbound" });
  const inboundConsoleLog = createSubsystemLogger("gateway/channels/whatsapp").child("inbound");
  const sock = options.sock;
  const socketSession = options.socketSession;
  const groupMetadata = options.groupMetadata;
  const {
    connectedAtMs,
    self,
    getCurrentSock,
    resolveInboundJid,
    resolveReactionTargetJids,
    rememberBaileysMessage,
    assertCanSendToJid,
    sendTrackedMessage,
    socketOperations,
  } = socketSession;
  const durableInboundQueue =
    options.durableInboundQueue ?? createWhatsAppDurableInboundQueue(options.accountId);
  const pendingMessageHandlers = new Set<Promise<void>>();
  let durableIngressActive = false;
  let nextReceiveOrder = 0;
  const publishPendingWorkState = (at = Date.now()) => {
    options.onPendingWorkChanged?.(
      pendingMessageHandlers.size +
        messageDebouncer.pendingWorkCount() +
        (durableIngressActive ? 1 : 0),
      at,
    );
  };
  const messageNormalizer = createWhatsAppInboundMessageNormalizer({
    cfg: options.cfg,
    loadConfig: options.loadConfig,
    accountId: options.accountId,
    verbose: options.verbose,
    socketSession,
    groupMetadata,
    parseTimestampSeconds: parseWhatsAppTimestampSeconds,
  });
  const normalizeInboundMessage = messageNormalizer.normalize;
  const shouldSkipRecentOutboundEcho = messageNormalizer.shouldSkipRecentOutboundEcho;

  const buildReadReceiptTarget = (
    inbound: WhatsAppNormalizedInboundMessage,
  ): WhatsAppReadReceiptTarget | undefined =>
    inbound.id
      ? {
          remoteJid: inbound.remoteJid,
          id: inbound.id,
          ...(inbound.participantJid ? { participant: inbound.participantJid } : {}),
        }
      : undefined;

  const maybeMarkInboundAsRead = async (target: WhatsAppReadReceiptTarget | undefined) => {
    if (!target || options.sendReadReceipts === false) {
      return;
    }
    const { id, remoteJid, participant } = target;
    try {
      await socketSession.markRead(target);
      const suffix = participant ? ` (participant ${participant})` : "";
      logWhatsAppVerbose(options.verbose, `Marked message ${id} as read for ${remoteJid}${suffix}`);
    } catch (err) {
      logWhatsAppVerbose(options.verbose, `Failed to mark message ${id} read: ${String(err)}`);
    }
  };

  const maybeMarkNonSelfChatReadReceipt = async (
    inbound: WhatsAppNormalizedInboundMessage,
    target: WhatsAppReadReceiptTarget | undefined,
  ) => {
    if (inbound.access.isSelfChat) {
      // Self-chat mode: never auto-send read receipts (blue ticks) on behalf of the owner.
      if (target?.id) {
        logWhatsAppVerbose(
          options.verbose,
          `Self-chat mode: skipping read receipt for ${target.id}`,
        );
      }
      return;
    }
    await maybeMarkInboundAsRead(target);
  };
  const messageDebouncer = createWhatsAppInboundMessageDebouncer({
    resolveDebounceMs: () =>
      resolveInboundDebounceMs({
        cfg: options.loadConfig?.() ?? options.cfg,
        channel: "whatsapp",
        overrideMs: options.debounceMs,
      }),
    onMessage: options.onMessage,
    shouldDebounce: options.shouldDebounce,
    markRead: maybeMarkInboundAsRead,
    onPendingWorkChanged: publishPendingWorkState,
    onError: (error) => {
      inboundLogger.error({ error: String(error) }, "failed handling inbound web message");
      inboundConsoleLog.error(`Failed handling inbound web message: ${String(error)}`);
    },
  });

  const appendReplyMaxAgeMs = socketSession.hasSyncedHistory
    ? (options.appendReplyMaxAgeMs ?? WHATSAPP_APPEND_REPLY_MAX_AGE_MS)
    : undefined;
  const shouldSkipStaleAppend = (
    msg: WAMessage,
    upsertType: string | undefined,
    receivedAt: number,
  ): boolean => {
    if (upsertType !== "append") {
      return false;
    }
    const APPEND_RECENT_GRACE_MS = 60_000;
    const msgTsSeconds = parseWhatsAppTimestampSeconds(msg.messageTimestamp);
    const msgTsMs = msgTsSeconds !== undefined ? msgTsSeconds * 1000 : 0;
    const appendAfterMs =
      appendReplyMaxAgeMs !== undefined
        ? receivedAt - appendReplyMaxAgeMs
        : connectedAtMs - APPEND_RECENT_GRACE_MS;
    return msgTsMs < appendAfterMs;
  };

  // Live rows keep receive-time identity facts until their first drain attempt.
  // Restart replay has no entry and re-normalizes from the persisted payload.
  type PreparedInbound = NonNullable<Awaited<ReturnType<typeof normalizeInboundMessage>>>;
  const preparedInboundByDurableId = new Map<string, Promise<PreparedInbound | null | undefined>>();

  const resolveApprovalReaction = (msg: WAMessage) =>
    maybeResolveWhatsAppApprovalReaction({
      cfg: options.loadConfig?.() ?? options.cfg,
      accountId: options.accountId,
      msg,
      selfJid: self.jid,
      selfLid: self.lid,
      resolveInboundJid,
      resolveReactionTargetJids,
      logVerboseMessage: (message) => logWhatsAppVerbose(options.verbose, message),
    });

  const isExcludedByGroupRegistry = (inbound: WhatsAppNormalizedInboundMessage): boolean => {
    // Fresh config and the normalizer's account id keep this check identical to group
    // gating across config reloads and multi-account groups inheritance.
    const cfg = options.loadConfig?.() ?? options.cfg;
    const policy = resolveWhatsAppInboundPolicy({
      cfg,
      accountId: options.accountId,
      selfE164: self.e164 ?? null,
    });
    const conversationId = inbound.access.admission.conversation.id;
    const groupPolicy = policy.resolveConversationGroupPolicy(conversationId);
    if (!groupPolicy.allowlistEnabled || groupPolicy.allowed) {
      return false;
    }
    // Rejecting here skips the downstream gating that used to explain this drop, so keep
    // the same deduplicated, account-aware normal-mode warning at this boundary.
    warnWhatsAppGroupNotRegistered({
      cfg,
      accountId: policy.account.accountId,
      conversationId,
      warn: inboundLogger.warn.bind(inboundLogger),
    });
    logWhatsAppVerbose(
      options.verbose,
      `Skipping media download for message from unregistered WhatsApp group ${inbound.remoteJid}.`,
    );
    return true;
  };

  const processDurableInboundMessage = async (
    admission: WhatsAppIngressAdmission,
    lifecycle: WhatsAppIngressLifecycle,
  ): Promise<"completed" | "deferred"> => {
    const { message: msg, ...context } = admission;
    rememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);
    const remoteJid = msg.key?.remoteJid;
    const id = msg.key?.id;
    const durableId =
      remoteJid && id ? createWhatsAppDurableInboundMessageId({ remoteJid, id }) : undefined;
    const preparation = durableId ? preparedInboundByDurableId.get(durableId) : undefined;
    if (durableId) {
      preparedInboundByDurableId.delete(durableId);
    }
    if (context.skipRecentOutboundEcho === true) {
      return "completed";
    }
    // Reactions do not normalize into chat messages. Resolve them while the drain
    // owns the claim so transient failures remain replayable.
    if (await resolveApprovalReaction(msg)) {
      return "completed";
    }
    const prepared = await preparation;
    if (prepared === null) {
      return "completed";
    }
    const inbound = prepared ?? (await normalizeInboundMessage(msg));
    if (!inbound) {
      return "completed";
    }
    const readReceipt = buildReadReceiptTarget(inbound);
    const deliveryReadReceipt = inbound.access.isSelfChat ? undefined : readReceipt;
    if (context.skipStaleAppend === true) {
      await maybeMarkNonSelfChatReadReceipt(inbound, readReceipt);
      return "completed";
    }

    // The groups map is the conversation allowlist. Apply it before enrichment so an
    // allowed sender in an excluded group never causes an attachment download or save.
    // Agent dispatch drops these messages anyway (on-message.ts applyGroupGating).
    if (inbound.group && isExcludedByGroupRegistry(inbound)) {
      await maybeMarkNonSelfChatReadReceipt(inbound, deliveryReadReceipt);
      return "completed";
    }

    const enriched = await enrichWhatsAppInboundMessage({
      msg: inbound.groupEdit ? { ...msg, message: inbound.groupEdit.message } : msg,
      sock,
      mediaMaxMb: options.mediaMaxMb,
    });
    if (!enriched) {
      await maybeMarkNonSelfChatReadReceipt(inbound, deliveryReadReceipt);
      return "completed";
    }

    recordAcceptedInboundActivity(options.accountId);
    const chatJid = inbound.remoteJid;
    const sendComposing = async () => {
      const currentSock = getCurrentSock();
      if (!currentSock) {
        return;
      }
      try {
        await assertCanSendToJid(chatJid, currentSock);
        await socketOperations.sendPresenceUpdate("composing", chatJid);
      } catch (err) {
        logWhatsAppVerbose(options.verbose, `Presence update failed: ${String(err)}`);
      }
    };
    const reply = async (text: string, optionsResult?: MiscMessageGenerationOptions) => {
      const resolved = await groupMetadata.resolveOutboundMentions(chatJid, text);
      const result = await sendTrackedMessage(
        chatJid,
        addWhatsAppOutboundMentionsToContent({ text: resolved.text }, resolved.mentionedJids),
        optionsResult,
      );
      return normalizeWhatsAppSendResult(result, "text");
    };
    const sendMedia = async (
      payload: AnyMessageContent,
      optionsValue?: MiscMessageGenerationOptions,
    ) => {
      const previewPayload = await addWhatsAppImagePreviewFields(payload);
      const result = await sendTrackedMessage(
        chatJid,
        await groupMetadata.applyOutboundMentions(chatJid, previewPayload),
        optionsValue,
      );
      return normalizeWhatsAppSendResult(result, "media");
    };
    const timestamp = inbound.messageTimestampMs;
    const mentionedJids = enriched.mentionedJids;
    const senderName = msg.pushName ?? undefined;

    inboundLogger.info(
      {
        from: inbound.from,
        to: self.e164 ?? "me",
        messageId: inbound.id,
        textLength: enriched.body.length,
        mediaType: enriched.mediaType,
        timestamp,
      },
      "inbound message",
    );
    const media =
      enriched.mediaPath || enriched.mediaType || enriched.mediaFileName || enriched.mediaKind
        ? {
            path: enriched.mediaPath,
            type: enriched.mediaType,
            fileName: enriched.mediaFileName,
            kind: enriched.mediaKind,
          }
        : undefined;
    const groupMentions = mentionedJids ? { jids: mentionedJids } : undefined;
    const group =
      inbound.group && (inbound.groupSubject || inbound.groupParticipants?.length || groupMentions)
        ? {
            subject: inbound.groupSubject,
            participants: inbound.groupParticipants,
            mentions: groupMentions,
          }
        : undefined;
    const channelStructuredContext = (
      [
        ["WhatsApp media", "media", enriched.nativeMedia],
        ["WhatsApp contact", enriched.contactContext?.kind, enriched.contactContext],
        ["WhatsApp external ad reply", "external_ad_reply", enriched.externalAdReplyContext],
      ] as const
    ).flatMap(([label, type, payload]) =>
      payload ? [{ label, source: "whatsapp", type, payload }] : [],
    );
    const inboundMessage: WhatsAppQueuedInboundMessage = {
      admission: inbound.access.admission,
      event: {
        id: inbound.groupEdit?.id ?? inbound.id,
        ...(inbound.groupEdit ? { isEdit: true } : {}),
        timestamp,
      },
      payload: {
        body: enriched.body,
        commandBody: enriched.commandBody,
        location: enriched.location ?? undefined,
        channelStructuredContext:
          channelStructuredContext.length > 0 ? channelStructuredContext : undefined,
        media,
      },
      platform: {
        chatJid: inbound.remoteJid,
        recipientJid: self.e164 ?? "me",
        pushName: senderName,
        sender: resolveComparableIdentity({
          jid: inbound.participantJid,
          e164: inbound.senderE164 ?? undefined,
          name: senderName,
        }),
        senderJid: inbound.participantJid,
        senderE164: inbound.senderE164 ?? undefined,
        senderName,
        self,
        selfJid: self.jid ?? undefined,
        selfLid: self.lid ?? undefined,
        selfE164: self.e164 ?? undefined,
        fromMe: Boolean(msg.key?.fromMe),
        sendComposing,
        reply,
        sendMedia,
      },
      quote: enriched.replyContext
        ? {
            context: enriched.replyContext,
            id: enriched.replyContext.id,
            body: enriched.replyContext.body,
            media: enriched.replyContext.media,
            sender: {
              displayName: enriched.replyContext.sender?.label ?? undefined,
              jid: enriched.replyContext.sender?.jid ?? undefined,
              e164: enriched.replyContext.sender?.e164 ?? undefined,
            },
          }
        : undefined,
      group,
      turnAdoptionLifecycle: lifecycle,
      readReceipt: deliveryReadReceipt,
      receiveOrder: context.receiveOrder ?? context.receivedAt,
    };
    if (inbound.groupEdit) {
      inboundMessage.wasMentioned =
        mentionedJids?.some((jid) => identitiesOverlap({ jid }, self, options.authDir)) ?? false;
    } else if (inbound.id) {
      const messageAdmission = inboundMessage.admission;
      cacheInboundMessageMeta(
        messageAdmission.accountId,
        inboundMessage.platform.chatJid,
        inbound.id,
        {
          participant: inboundMessage.platform.senderJid,
          participantE164:
            messageAdmission.conversation.kind === "direct"
              ? inboundMessage.platform.senderE164
              : undefined,
          body: inboundMessage.payload.body,
          media: enriched.nativeMedia,
          fromMe: inboundMessage.platform.fromMe,
        },
      );
    }
    await messageDebouncer.enqueue(inboundMessage);
    return "deferred";
  };

  const durableInboundMonitor = createWhatsAppIngressMonitor({
    queue: durableInboundQueue,
    dispatch: async (admission, lifecycle) => ({
      kind: await processDurableInboundMessage(admission, lifecycle),
    }),
    pollIntervalMs: WHATSAPP_INGRESS_DRAIN_INTERVAL_MS,
    onLog: (message) => inboundLogger.warn({ message }, "whatsapp ingress drain"),
    onError: (error) =>
      inboundLogger.error({ error: formatError(error) }, "whatsapp durable inbound drain failed"),
    onActivityChange: (active) => {
      durableIngressActive = active;
      publishPendingWorkState();
    },
  });

  const trackPendingTask = (promise: Promise<void>) => {
    const task = promise.catch((err: unknown) => {
      inboundLogger.error({ error: String(err) }, "messages.upsert handler error");
      inboundConsoleLog.error(`Messages upsert handler error: ${String(err)}`);
    });
    pendingMessageHandlers.add(task);
    publishPendingWorkState();
    void task.finally(() => {
      pendingMessageHandlers.delete(task);
      publishPendingWorkState();
    });
    return task;
  };

  type PreparedUpsertMessage = {
    msg: WAMessage;
    upsertType: "notify" | "append";
    receiveOrder: number;
    queueReceivedAt: number;
    skipRecentOutboundEcho: boolean;
    skipStaleAppend: boolean;
  };

  type PostAdmissionPrep = () => Promise<void>;

  const admitSingleMessage = async (
    entry: PreparedUpsertMessage,
  ): Promise<PostAdmissionPrep | undefined> => {
    const {
      msg,
      upsertType,
      receiveOrder,
      queueReceivedAt,
      skipRecentOutboundEcho,
      skipStaleAppend,
    } = entry;
    const remoteJid = msg.key?.remoteJid;
    const id = msg.key?.id;
    const durableId =
      remoteJid && id ? createWhatsAppDurableInboundMessageId({ remoteJid, id }) : undefined;
    let resolvePrepared: ((inbound: PreparedInbound | null | undefined) => void) | undefined;
    // A redelivery must not replace the first accepted delivery's preparation.
    if (durableId && !preparedInboundByDurableId.has(durableId)) {
      pruneMapToMaxSize(preparedInboundByDurableId, 999);
      const prepared = createDeferred<PreparedInbound | null | undefined>();
      resolvePrepared = prepared.resolve;
      preparedInboundByDurableId.set(durableId, prepared.promise);
    }
    const finishPreparation = (
      inbound: PreparedInbound | null | undefined,
      keepForDrain = false,
    ) => {
      resolvePrepared?.(inbound);
      if (!keepForDrain && durableId && resolvePrepared) {
        preparedInboundByDurableId.delete(durableId);
      }
    };
    let result: Awaited<ReturnType<typeof durableInboundMonitor.admit>>;
    try {
      // Shared admission owns the serialized [0, 100, 300] append retries and
      // returns the atomic accepted/pending/completed queue verdict.
      result = await durableInboundMonitor.admit(
        {
          message: msg,
          upsertType,
          skipStaleAppend,
          skipRecentOutboundEcho,
          receivedAt: queueReceivedAt,
          receiveOrder,
        },
        { receivedAt: queueReceivedAt },
      );
    } catch (error) {
      finishPreparation(undefined);
      const formattedError = formatError(error);
      inboundLogger.error(
        { error: formattedError },
        "failed persisting durable WhatsApp inbound after retries; message dropped",
      );
      inboundConsoleLog.error(
        `Failed persisting durable WhatsApp inbound after retries; message dropped: ${formattedError}`,
      );
      return undefined;
    }
    if (result.kind === "durable" && result.queueResult.kind === "completed") {
      finishPreparation(undefined);
      return async () => {
        const inbound = await normalizeInboundMessage(msg).catch((error: unknown) => {
          inboundLogger.warn(
            { error: formatError(error) },
            "failed preparing read receipt for completed WhatsApp inbound",
          );
          return null;
        });
        if (inbound) {
          await maybeMarkNonSelfChatReadReceipt(inbound, buildReadReceiptTarget(inbound));
        }
      };
    }
    if (result.kind === "durable" && result.queueResult.kind === "accepted") {
      if (skipRecentOutboundEcho) {
        finishPreparation(null);
        return undefined;
      }
      return async () => {
        try {
          finishPreparation(await normalizeInboundMessage(msg), true);
        } catch (error) {
          finishPreparation(undefined);
          inboundLogger.warn(
            { error: formatError(error) },
            "failed preparing WhatsApp inbound identity; durable drain will normalize again",
          );
        }
      };
    }
    // Pending redelivery leaves the first accepted delivery's preparation in place.
    finishPreparation(undefined);
    return undefined;
  };

  const handleReactionUpsertMessage = async (entry: PreparedUpsertMessage) => {
    let approvalReactionResolved = false;
    try {
      approvalReactionResolved =
        !entry.skipRecentOutboundEcho && (await resolveApprovalReaction(entry.msg));
    } catch (error) {
      // Admit this reaction for durable replay without aborting its batch siblings.
      inboundLogger.warn(
        { error: formatError(error) },
        "whatsapp approval reaction resolution failed; admitting reaction for durable replay",
      );
    }
    if (approvalReactionResolved) {
      return;
    }
    const postPrep = await admitSingleMessage(entry);
    if (postPrep) {
      await postPrep();
    }
  };

  const admitNonReactionBatch = async (entries: PreparedUpsertMessage[]) => {
    // Chain post-admission preparation sequentially per batch, starting each
    // message's prep as soon as its own durable admission completes so a paused
    // sibling append cannot deadlock drain waiting on an earlier message's prep.
    let batchPrepChain = Promise.resolve();
    for (const entry of entries) {
      const postPrep = await admitSingleMessage(entry);
      if (postPrep) {
        batchPrepChain = trackPendingTask(batchPrepChain.then(() => postPrep()));
      }
    }
  };

  let lastQueueReceivedAt = 0;
  let admissionChain = Promise.resolve();
  const handleMessagesUpsertEvent = (
    upsert: { type?: string; messages?: Array<WAMessage> },
    receivedAt = Date.now(),
  ) => {
    if (upsert.type !== "notify" && upsert.type !== "append") {
      return;
    }
    const upsertType = upsert.type;
    const regularEntries: PreparedUpsertMessage[] = [];
    const reactionEntries: PreparedUpsertMessage[] = [];
    for (const msg of upsert.messages ?? []) {
      if (!msg.message && msg.messageStubType === WAMessageStubType.CIPHERTEXT) {
        // Baileys re-emits the decrypted copy under the same key after a
        // placeholder resend; admitting the stub would complete that key first.
        continue;
      }
      rememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);
      // Keep the true arrival timestamp for append age checks, while using a
      // strictly monotonic queue timestamp so same-ms durable rows drain in FIFO order.
      const queueReceivedAt = Math.max(receivedAt, lastQueueReceivedAt + 1);
      lastQueueReceivedAt = queueReceivedAt;
      const entry: PreparedUpsertMessage = {
        msg,
        upsertType,
        receiveOrder: nextReceiveOrder++,
        queueReceivedAt,
        skipRecentOutboundEcho: shouldSkipRecentOutboundEcho(msg),
        skipStaleAppend: shouldSkipStaleAppend(msg, upsertType, receivedAt),
      };
      if (msg.message?.reactionMessage) {
        reactionEntries.push(entry);
      } else {
        regularEntries.push(entry);
      }
    }
    if (regularEntries.length > 0) {
      // Serialize only fast durable admission for non-reaction messages so
      // multi-message startup batches keep strict FIFO order without blocking
      // on slow approval reactions or group metadata fetches.
      admissionChain = trackPendingTask(
        admissionChain.then(() => admitNonReactionBatch(regularEntries)),
      );
    }
    for (const reactionEntry of reactionEntries) {
      trackPendingTask(handleReactionUpsertMessage(reactionEntry));
    }
  };
  const drainInboundBeforeSocketClose = async () => {
    // Interleave force-flush with event-driven wait for drain dispatch so close
    // cannot deadlock inside the debounce window. Debounce semantics stay intact.
    for (;;) {
      await messageDebouncer.drain();
      if (pendingMessageHandlers.size === 0) {
        break;
      }
      const handlers = Array.from(pendingMessageHandlers);
      await Promise.race([
        Promise.allSettled(handlers),
        messageDebouncer.waitForWorkOrIdle(handlers, pendingMessageHandlers.size === 0),
      ]);
      if (pendingMessageHandlers.size === 0 && !messageDebouncer.hasPendingWork()) {
        break;
      }
    }
    await messageDebouncer.drain();
    // A flush can adopt one claim and wake the next row in the same lane.
    // Alternate until neither the monitor nor debounce layer can create more work.
    for (;;) {
      await durableInboundMonitor.waitForIdle();
      if (!messageDebouncer.hasPendingWork()) {
        break;
      }
      await messageDebouncer.drain();
    }
    await durableInboundMonitor.stop();
  };
  const drainInboundBeforeSocketCloseWithTimeout = async () => {
    try {
      await raceWithTimeout(
        drainInboundBeforeSocketClose(),
        INBOUND_CLOSE_DRAIN_TIMEOUT_MS,
        () => {
          throw new Error(
            `Timed out draining WhatsApp inbound debounce after ${INBOUND_CLOSE_DRAIN_TIMEOUT_MS}ms`,
          );
        },
        { ref: false },
      );
    } finally {
      // Start abort/dispose even when channel work ignored the graceful bound;
      // a successor must not share this account queue with a live owner.
      void durableInboundMonitor.stop();
    }
  };
  let detachMessagesUpsert: (() => void) | undefined;
  const start = () => {
    if (detachMessagesUpsert) {
      return;
    }
    // Start durable ingress before releasing buffered startup upserts so
    // synchronous short-circuit paths (such as outbound echoes) admit cleanly.
    durableInboundMonitor.start();
    detachMessagesUpsert = listenForStartupUpserts(sock, handleMessagesUpsertEvent);
  };
  const stopIntake = () => {
    detachMessagesUpsert?.();
    detachMessagesUpsert = undefined;
  };

  return {
    start,
    stopIntake,
    drain: drainInboundBeforeSocketCloseWithTimeout,
  } as const;
}
