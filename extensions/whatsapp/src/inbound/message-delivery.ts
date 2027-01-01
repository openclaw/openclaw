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
import { isControlCommandMessage } from "openclaw/plugin-sdk/command-detection";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createPersistentDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getChildLogger } from "openclaw/plugin-sdk/logging-core";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseStrictFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import {
  racePromiseWithAbortSignal,
  raceWithTimeout,
  resolveTimeoutMs,
} from "openclaw/plugin-sdk/time-runtime";
import { maybeResolveWhatsAppApprovalReaction } from "../approval-reactions.js";
import { logWhatsAppVerbose, whatsappInboundLog } from "../auto-reply/loggers.js";
import { warnWhatsAppGroupNotRegistered } from "../auto-reply/monitor/group-registry-warning.js";
import { identitiesOverlap, resolveComparableIdentity } from "../identity.js";
import { addWhatsAppImagePreviewFields } from "../image-preview.js";
import { resolveWhatsAppInboundPolicy } from "../inbound-policy.js";
import { cacheInboundMessageMeta } from "../quoted-message.js";
import { getOptionalWhatsAppRuntime, getWhatsAppChannelRuntime } from "../runtime.js";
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
import { extractText, hasInboundUserContent } from "./extract.js";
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
import type { WebInboundCallbackMessage } from "./types.js";

const INBOUND_CLOSE_DRAIN_TIMEOUT_MS = 5_000;
const WHATSAPP_INGRESS_DRAIN_INTERVAL_MS = 1_000;
export const WHATSAPP_APPEND_REPLY_MAX_AGE_MS = 20 * 60_000;
const WHATSAPP_APPEND_DM_REPLY_MAX_AGE_MS = 24 * 60 * 60_000;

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
  receiveGroupRevokes?: boolean;
  mediaMaxMb?: number;
  sendReadReceipts?: boolean;
  debounceMs?: number;
  appendReplyMaxAgeMs?: number;
  shouldDebounce?: (msg: WebInboundCallbackMessage) => boolean;
  onPendingWorkChanged?: (pendingWorkCount: number, at?: number) => void;
  durableInboundQueue?: WhatsAppDurableInboundQueue;
};

export function createWhatsAppMessageDeliveryCoordinator(options: WhatsAppMessageDeliveryOptions) {
  const inboundLogger = getChildLogger({ module: "web-inbound" });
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
  // Baileys resends whatever getMessage returns for a retry receipt, as this account.
  // Only this account's own messages may be resent; other senders' messages stay out.
  const rememberOwnBaileysMessage = (msg: WAMessage) => {
    if (msg.key?.fromMe) {
      rememberBaileysMessage(msg.key.remoteJid, msg.key.id, msg.message);
    }
  };
  const durableInboundQueue =
    options.durableInboundQueue ?? createWhatsAppDurableInboundQueue(options.accountId);
  const adoptedMedia = createPersistentDedupeCache<number>({
    globalKey: Symbol.for("openclaw.whatsapp.adopted-media"),
    ttlMs: 24 * 60 * 60_000,
    maxSize: 5000,
    persistent: {
      namespace: "whatsapp.adopted-media",
      maxEntries: 5000,
      openStore: (params) => getOptionalWhatsAppRuntime()?.state.openKeyedStoreV2<number>(params),
      readTimestamp: (time) => time,
      logError: () => inboundLogger.warn("Failed to persist WhatsApp media receipts"),
    },
  });
  const pendingMedia = new Map<string, Promise<boolean>>();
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
  const trackInboundWork = (task: Promise<void>) => {
    pendingMessageHandlers.add(task);
    publishPendingWorkState();
    void task.finally(() => {
      pendingMessageHandlers.delete(task);
      publishPendingWorkState();
    });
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
    resolveConfig: () => options.loadConfig?.() ?? options.cfg,
    resolveDebounceMs: () => {
      const cfg = options.loadConfig?.() ?? options.cfg;
      const inbound = cfg.messages?.inbound;
      if (
        (options.debounceMs ?? inbound?.byChannel?.whatsapp ?? inbound?.debounceMs) === undefined
      ) {
        return undefined;
      }
      return resolveInboundDebounceMs({ cfg, channel: "whatsapp", overrideMs: options.debounceMs });
    },
    onMessage: async (msg) => {
      if (msg.event.revision !== "revoke" || options.receiveGroupRevokes) {
        await options.onMessage(msg);
      }
    },
    shouldDebounce: options.shouldDebounce,
    markRead: maybeMarkInboundAsRead,
    onPendingWorkChanged: publishPendingWorkState,
    onError: (error) => {
      inboundLogger.error({ error: String(error) }, "failed handling inbound web message");
      whatsappInboundLog.error(`Failed handling inbound web message: ${String(error)}`);
    },
  });

  const appendReplyMaxAgeMs = socketSession.hasSyncedHistory
    ? (options.appendReplyMaxAgeMs ?? WHATSAPP_APPEND_REPLY_MAX_AGE_MS)
    : undefined;
  const resolveDirectChat = async (key: WAMessage["key"]) => {
    for (const jid of [key.remoteJid, key.remoteJidAlt]) {
      const resolved = jid ? await resolveInboundJid(jid).catch(() => null) : null;
      if (resolved) {
        return resolved;
      }
    }
    return undefined;
  };
  const collectPhoneReplies = async (batch: readonly WAMessage[]) => {
    const latestByChat = new Map<string, number>();
    for (const msg of batch) {
      const { key, message, messageTimestamp } = msg;
      if (
        !key?.fromMe ||
        !message ||
        !hasInboundUserContent(message) ||
        shouldSkipRecentOutboundEcho(msg)
      ) {
        continue;
      }
      const chat = await resolveDirectChat(key);
      const sentAt = parseWhatsAppTimestampSeconds(messageTimestamp) ?? 0;
      if (chat && sentAt > (latestByChat.get(chat) ?? 0)) {
        latestByChat.set(chat, sentAt);
      }
    }
    return latestByChat;
  };
  const resolveStaleAppendReason = async (
    msg: WAMessage,
    upsertType: string | undefined,
    getPhoneReplies: () => Promise<Map<string, number>>,
  ): Promise<string | undefined> => {
    if (upsertType !== "append") {
      return undefined;
    }
    const APPEND_RECENT_GRACE_MS = 60_000;
    const msgTsSeconds = parseWhatsAppTimestampSeconds(msg.messageTimestamp);
    if (msgTsSeconds === undefined) {
      return "no valid timestamp";
    }
    const msgTsMs = msgTsSeconds * 1000;
    const appendAfterMs =
      appendReplyMaxAgeMs !== undefined
        ? Date.now() - appendReplyMaxAgeMs
        : connectedAtMs - APPEND_RECENT_GRACE_MS;
    if (msgTsMs >= appendAfterMs) {
      return undefined;
    }
    const chatJid = msg.key?.remoteJid;
    if (
      appendReplyMaxAgeMs !== WHATSAPP_APPEND_REPLY_MAX_AGE_MS ||
      !chatJid ||
      msg.key.fromMe ||
      chatJid.endsWith("@g.us") ||
      msgTsMs < Date.now() - WHATSAPP_APPEND_DM_REPLY_MAX_AGE_MS
    ) {
      return "too old";
    }
    const chat = await resolveDirectChat(msg.key);
    if (!chat || chat === self.e164) {
      return "too old";
    }
    const repliedAt = (await getPhoneReplies()).get(chat);
    return repliedAt !== undefined && repliedAt > msgTsSeconds
      ? "answered from the phone"
      : undefined;
  };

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
    rememberOwnBaileysMessage(msg);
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
    if (await resolveApprovalReaction(msg)) {
      return "completed";
    }
    const prepared = await preparation;
    if (prepared === null) {
      return "completed";
    }
    const inbound =
      prepared ??
      (await normalizeInboundMessage(msg, context.skipStaleAppend ? "prepare" : "delivery"));
    if (!inbound) {
      return "completed";
    }
    const readReceipt = buildReadReceiptTarget(inbound);
    const deliveryReadReceipt = inbound.access.isSelfChat ? undefined : readReceipt;
    if (context.skipStaleAppend === true) {
      await maybeMarkNonSelfChatReadReceipt(inbound, readReceipt);
      return "completed";
    }

    if (inbound.group && isExcludedByGroupRegistry(inbound)) {
      await maybeMarkNonSelfChatReadReceipt(inbound, deliveryReadReceipt);
      return "completed";
    }

    const mediaKey = (messageId: string, kind: string) =>
      sha256Hex(
        JSON.stringify([
          options.accountId,
          self.jid,
          inbound.access.admission.conversation.id,
          inbound.access.admission.sender.id,
          Boolean(msg.key.fromMe),
          kind,
          messageId,
        ]),
      );
    const canMatchMedia = !inbound.revision && (!inbound.group || Boolean(inbound.participantJid));
    let receipt: { key: string; finish: (accepted: boolean) => void } | undefined;
    const enriched = await enrichWhatsAppInboundMessage({
      cfg: options.cfg,
      signal: lifecycle.abortSignal,
      msg: inbound.revision ? { ...msg, message: inbound.revision.message } : msg,
      sock,
      revoke: inbound.revision?.message === null,
      skipMedia: async (parentId, kind) => {
        if (!canMatchMedia || !inbound.id) {
          return false;
        }
        const key = mediaKey(parentId ?? inbound.id, kind);
        const pending = pendingMedia.get(key);
        if (pending) {
          lifecycle.onDeferred();
        }
        const adopted = pending
          ? await racePromiseWithAbortSignal(pending, lifecycle.abortSignal)
          : Boolean((parentId || !prepared) && (await adoptedMedia.lookup(key)));
        lifecycle.abortSignal.throwIfAborted();
        if (!adopted) {
          const active = createDeferred<boolean>();
          pendingMedia.set(key, active.promise);
          const finish = (accepted: boolean) => {
            lifecycle.abortSignal.removeEventListener("abort", release);
            if (pendingMedia.get(key) === active.promise) {
              pendingMedia.delete(key);
            }
            active.resolve(accepted);
          };
          const release = () => finish(false);
          lifecycle.abortSignal.addEventListener("abort", release, { once: true });
          receipt = { key, finish };
        } else {
          cacheInboundMessageMeta(options.accountId, inbound.remoteJid, inbound.id, {
            participant: inbound.participantJid,
            participantE164: inbound.group ? undefined : (inbound.senderE164 ?? undefined),
            body: extractText(msg.message ?? undefined) ?? "",
            media: { kind },
            fromMe: Boolean(msg.key.fromMe),
          });
          if (pending) {
            await lifecycle.onAdopted();
          }
        }
        return adopted;
      },
      mediaMaxMb: options.mediaMaxMb,
      authDir: options.authDir,
    }).catch((error: unknown) => {
      receipt?.finish(false);
      if (lifecycle.abortSignal.aborted) {
        return null;
      }
      throw error;
    });
    if (lifecycle.abortSignal.aborted) {
      await lifecycle.onCancelled?.();
      return "deferred";
    }
    if (!enriched?.mediaPath || inbound.access.admission.ingress.admission !== "dispatch") {
      receipt?.finish(false);
      receipt = undefined;
    }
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
        ["WhatsApp album", "album", enriched.album],
        ["WhatsApp contact", enriched.contactContext?.kind, enriched.contactContext],
        ["WhatsApp external ad reply", "external_ad_reply", enriched.externalAdReplyContext],
      ] as const
    ).flatMap(([label, type, payload]) =>
      payload ? [{ label, source: "whatsapp", type, payload }] : [],
    );
    const revision = inbound.revision
      ? inbound.revision.message === null
        ? "revoke"
        : "edit"
      : undefined;
    const inboundMessage: WhatsAppQueuedInboundMessage = {
      admission: inbound.access.admission,
      event: {
        id: inbound.revision?.id ?? inbound.id,
        revision,
        ...(revision === "edit" ? { isEdit: true } : {}),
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
        sender: resolveComparableIdentity({ ...inbound.sender, name: senderName }),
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
      ...(enriched.forwarded ? { forwarded: true as const } : {}),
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
    if (inbound.revision) {
      inboundMessage.wasMentioned =
        mentionedJids?.some((jid) => identitiesOverlap({ jid }, self, options.authDir)) ?? false;
    } else if (inbound.id && !enriched.albumHeader) {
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
    const albumId = enriched.albumHeader ? inbound.id : enriched.album?.id;
    if (albumId && !inbound.revision) {
      const text = enriched.commandBody;
      const cfg = options.loadConfig?.() ?? options.cfg;
      const immediate =
        !enriched.forwarded &&
        text.includes("/") &&
        (isAbortRequestText(text) ||
          isControlCommandMessage(text, cfg) ||
          (inbound.group &&
            mentionedJids?.length &&
            (await getWhatsAppChannelRuntime().commands.hasExecutableCommand?.(text, cfg, {
              channel: "whatsapp",
              groupContext: { Provider: "whatsapp", ChatType: "group", To: self.e164 ?? "me" },
            }))));
      if (!immediate) {
        inboundMessage.album = {
          id: albumId,
          header: enriched.albumHeader,
          index: enriched.albumIndex,
        };
      }
    }
    if (receipt) {
      const { key, finish } = receipt;
      let accepted = false;
      const release = () => finish(false);
      inboundMessage.turnAdoptionLifecycle = {
        ...lifecycle,
        acceptMedia: () => {
          accepted = true;
        },
        onAdopted: async () => {
          try {
            await lifecycle.onAdopted();
            if (accepted) {
              trackInboundWork(adoptedMedia.register(key, Date.now()));
            }
            finish(accepted);
          } catch (error) {
            release();
            throw error;
          }
        },
        onFailed: (error) => {
          release();
          return lifecycle.onFailed?.(error);
        },
        onCancelled: () => {
          release();
          return lifecycle.onCancelled?.();
        },
        onDropped: (reason) => {
          release();
          return lifecycle.onDropped?.(reason);
        },
        onAbandoned: () => {
          release();
          return lifecycle.onAbandoned();
        },
      };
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

  const handleMessagesUpsert = async (upsert: { type?: string; messages?: Array<WAMessage> }) => {
    if (upsert.type !== "notify" && upsert.type !== "append") {
      return;
    }
    const batch = upsert.messages ?? [];
    let phoneReplies: Promise<Map<string, number>> | undefined;
    const getPhoneReplies = () => (phoneReplies ??= collectPhoneReplies(batch));
    for (const msg of batch) {
      if (!msg.message && msg.messageStubType === WAMessageStubType.CIPHERTEXT) {
        continue;
      }
      rememberOwnBaileysMessage(msg);

      const receiveOrder = nextReceiveOrder++;
      const skipRecentOutboundEcho = shouldSkipRecentOutboundEcho(msg);
      let approvalReactionResolved = false;
      try {
        approvalReactionResolved = !skipRecentOutboundEcho && (await resolveApprovalReaction(msg));
      } catch (error) {
        inboundLogger.warn(
          { error: formatError(error) },
          "whatsapp approval reaction resolution failed; admitting reaction for durable replay",
        );
      }
      if (approvalReactionResolved) {
        continue;
      }

      const receivedAt = Date.now();
      const staleAppendReason = await resolveStaleAppendReason(msg, upsert.type, getPhoneReplies);
      const remoteJid = msg.key?.remoteJid;
      const id = msg.key?.id;
      const durableId =
        remoteJid && id ? createWhatsAppDurableInboundMessageId({ remoteJid, id }) : undefined;
      let resolvePrepared: ((inbound: PreparedInbound | null | undefined) => void) | undefined;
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
        result = await durableInboundMonitor.admit(
          {
            message: msg,
            upsertType: upsert.type,
            skipStaleAppend: staleAppendReason !== undefined,
            skipRecentOutboundEcho,
            receivedAt,
            receiveOrder,
          },
          { receivedAt },
        );
      } catch (error) {
        finishPreparation(undefined);
        const formattedError = formatError(error);
        inboundLogger.error(
          { error: formattedError },
          "failed persisting durable WhatsApp inbound after retries; message dropped",
        );
        whatsappInboundLog.error(
          `Failed persisting durable WhatsApp inbound after retries; message dropped: ${formattedError}`,
        );
        continue;
      }
      if (result.kind === "durable" && result.queueResult.kind === "completed") {
        finishPreparation(undefined);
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
      } else if (result.kind === "durable" && result.queueResult.kind === "accepted") {
        if (skipRecentOutboundEcho) {
          finishPreparation(null);
        } else {
          try {
            const inbound = await normalizeInboundMessage(msg);
            finishPreparation(inbound, true);
            if (staleAppendReason && inbound && !inbound.group && socketSession.hasSyncedHistory) {
              whatsappInboundLog.info(`Skipped WhatsApp DM: ${staleAppendReason}`, {
                messageId: inbound.id,
                timestamp: inbound.messageTimestampMs,
                receivedAt,
                consoleMessage: false,
              });
            }
          } catch (error) {
            finishPreparation(undefined);
            inboundLogger.warn(
              { error: formatError(error) },
              "failed preparing WhatsApp inbound identity; durable drain will normalize again",
            );
          }
        }
      } else {
        finishPreparation(undefined);
      }
    }
  };
  const handleMessagesUpsertEvent = (upsert: { type?: string; messages?: Array<WAMessage> }) => {
    const task = handleMessagesUpsert(upsert).catch((err: unknown) => {
      inboundLogger.error({ error: String(err) }, "messages.upsert handler error");
      whatsappInboundLog.error(`Messages upsert handler error: ${String(err)}`);
    });
    trackInboundWork(task);
  };
  const drainInboundBeforeSocketClose = async () => {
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
    for (;;) {
      await durableInboundMonitor.waitForIdle();
      if (!messageDebouncer.hasPendingWork()) {
        break;
      }
      await messageDebouncer.drain();
    }
    await durableInboundMonitor.stop();
    await Promise.allSettled(pendingMessageHandlers);
  };
  const drainInboundBeforeSocketCloseWithTimeout = async () => {
    const timeoutMs = resolveTimeoutMs(
      "plugin.whatsapp.inbound-close-drain",
      INBOUND_CLOSE_DRAIN_TIMEOUT_MS,
      options.cfg,
    );
    try {
      await raceWithTimeout(
        drainInboundBeforeSocketClose(),
        timeoutMs,
        () => {
          throw new Error(`Timed out draining WhatsApp inbound debounce after ${timeoutMs}ms`);
        },
        { ref: false },
      );
    } finally {
      void durableInboundMonitor.stop();
    }
  };
  let detachMessagesUpsert: (() => void) | undefined;
  const start = () => {
    if (detachMessagesUpsert) {
      return;
    }
    detachMessagesUpsert = socketSession.listen("messages.upsert", handleMessagesUpsertEvent);
    durableInboundMonitor.start();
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
