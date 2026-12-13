import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
  type MessageReceiptSourceResult,
} from "openclaw/plugin-sdk/channel-outbound";
import type { MarkdownTableMode, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  buildOutboundMediaLoadOptions,
  resolveFfmpegBin,
  type OutboundMediaAccess,
} from "openclaw/plugin-sdk/media-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import type { ChunkMode, ReplyPayload } from "openclaw/plugin-sdk/reply-chunking";
import {
  isReasoningReplyPayload,
  resolveTextChunksWithFallback,
  sendMediaWithLeadingCaption,
} from "openclaw/plugin-sdk/reply-payload";
import {
  hasExplicitReplyTarget,
  isSingleUseReplyToMode,
} from "openclaw/plugin-sdk/reply-reference";
import { loadWebMedia } from "openclaw/plugin-sdk/web-media";
import {
  listWhatsAppSendResultMessageIds,
  mergeWhatsAppAcceptedSendError,
  rememberWhatsAppAcceptedSend,
  rememberWhatsAppPartialSend,
  withWhatsAppLogicalDeliveryActivity,
  type WhatsAppSendKind,
  type WhatsAppSendResult,
} from "../inbound/send-result.js";
import type { AdmittedWebInboundMessage } from "../inbound/types.js";
import {
  type DeliverableWhatsAppOutboundPayload,
  normalizeWhatsAppOutboundPayload,
  normalizeWhatsAppPayloadTextPreservingIndentation,
  prepareWhatsAppOutboundMedia,
} from "../outbound-media-contract.js";
import { buildQuotedMessageOptions, lookupInboundMessageMeta } from "../quoted-message.js";
import { newConnectionId } from "../reconnect.js";
import { markdownToWhatsAppChunks } from "../targets-runtime.js";
import { whatsappOutboundLog } from "./loggers.js";

export type WhatsAppReplyDeliveryResult = Awaited<ReturnType<typeof deliverWebReply>>;

export type WhatsAppReplyTransportContext = Omit<
  ReturnType<typeof createWhatsAppReplyTransportContext>,
  "senderJid" | "correlationId"
> & {
  senderJid?: string;
  correlationId?: string;
};

export function createWhatsAppReplyTransportContext(msg: AdmittedWebInboundMessage) {
  const admission = msg.admission;
  return {
    accountId: admission.accountId,
    replyToMode: admission.account.replyToMode,
    conversationId: admission.conversation.id,
    conversationKind: admission.conversation.kind,
    chatJid: msg.platform.chatJid,
    senderJid: msg.platform.senderJid,
    recipientJid: msg.platform.recipientJid,
    correlationId: msg.event.id,
    reply: msg.platform.reply,
    sendMedia: msg.platform.sendMedia,
  };
}

function resolveWhatsAppReceiptKind(
  results: readonly WhatsAppSendResult[],
): Parameters<typeof createMessageReceiptFromOutboundResults>[0]["kind"] {
  if (results.length > 0 && results.every((result) => result.kind === "text")) {
    return "text";
  }
  if (results.length > 0 && results.every((result) => result.kind === "media")) {
    return "media";
  }
  return "unknown";
}

function createWhatsAppReplyDeliveryReceipt(
  results: readonly WhatsAppSendResult[],
): MessageReceipt {
  const receiptResultsById = new Map<string, MessageReceiptSourceResult>();
  for (const result of results) {
    const parts = result.receipt?.parts.length
      ? result.receipt.parts
      : listWhatsAppSendResultMessageIds(result).map((platformMessageId) => ({
          platformMessageId,
          raw: undefined,
        }));
    for (const part of parts) {
      receiptResultsById.set(part.platformMessageId, {
        ...(part.raw ?? { channel: "whatsapp", messageId: part.platformMessageId }),
        meta: {
          ...part.raw?.meta,
          kind: result.kind,
          providerAccepted: result.providerAccepted,
        },
      });
    }
  }
  return createMessageReceiptFromOutboundResults({
    results: [...receiptResultsById.values()],
    kind: resolveWhatsAppReceiptKind(results),
  });
}

type WhatsAppReplyDeliveryParams = {
  replyResult: ReplyPayload;
  normalizedReplyResult?: DeliverableWhatsAppOutboundPayload<ReplyPayload>;
  transport: WhatsAppReplyTransportContext;
  mediaLocalRoots?: readonly string[];
  mediaAccess?: OutboundMediaAccess;
  cfg: OpenClawConfig;
  loadMediaConfig?: () => OpenClawConfig;
  textLimit: number;
  chunkMode?: ChunkMode;
  replyLogger: {
    info: (obj: object, msg: string) => void;
    warn: (obj: object, msg: string) => void;
  };
  connectionId?: string;
  tableMode?: MarkdownTableMode;
  onMediaAccepted?: (mediaUrl: string) => void;
};

export async function deliverWebReply(params: WhatsAppReplyDeliveryParams) {
  return await withWhatsAppLogicalDeliveryActivity(() => deliverWebReplyInActivityScope(params));
}

async function deliverWebReplyInActivityScope(params: WhatsAppReplyDeliveryParams) {
  const { replyResult, transport, textLimit, replyLogger, connectionId } = params;
  const conversationId = transport.conversationId;
  const isGroupConversation = transport.conversationKind === "group";
  const replyStarted = Date.now();
  const sendResults: WhatsAppSendResult[] = [];
  const acceptedMediaUrls = new Set<string>();
  const recordMediaAccepted = (mediaUrl: string) => {
    acceptedMediaUrls.add(mediaUrl);
    params.onMediaAccepted?.(mediaUrl);
  };
  const finishDelivery = () => {
    const receipt = createWhatsAppReplyDeliveryReceipt(sendResults);
    return {
      results: sendResults,
      receipt,
      providerAccepted: sendResults.some((result) => result.providerAccepted),
    };
  };
  const preserveAcceptedDeliveryError = (
    error: unknown,
    kind?: WhatsAppSendKind,
    mediaUrl?: string,
  ) => {
    const sendKind = kind ?? sendResults[0]?.kind ?? "text";
    if (isChannelPartialDeliveryError(error)) {
      const accepted = rememberWhatsAppPartialSend({
        error,
        kind: sendKind,
        results: sendResults,
      });
      if (accepted && mediaUrl) {
        recordMediaAccepted(mediaUrl);
      }
    }
    return mergeWhatsAppAcceptedSendError({
      error,
      kind: sendKind,
      results: sendResults,
    });
  };
  const rememberSendResult = (result: WhatsAppSendResult | undefined, mediaUrl?: string) => {
    if (!result) {
      return;
    }
    try {
      rememberWhatsAppAcceptedSend({
        accountId: transport.accountId,
        result,
        results: sendResults,
      });
    } catch (error: unknown) {
      if (sendResults.some((accepted) => accepted.providerAccepted)) {
        throw preserveAcceptedDeliveryError(error, result.kind);
      }
      throw error;
    } finally {
      // The owner appends the validated result before activity bookkeeping can throw.
      if (mediaUrl && sendResults.includes(result)) {
        recordMediaAccepted(mediaUrl);
      }
    }
  };
  if (isReasoningReplyPayload(replyResult)) {
    whatsappOutboundLog.debug(`Suppressed reasoning payload to ${conversationId}`);
    return finishDelivery();
  }
  const tableMode = params.tableMode ?? "code";
  const chunkMode = params.chunkMode ?? "length";
  const normalizedReply =
    params.normalizedReplyResult ??
    normalizeWhatsAppOutboundPayload(replyResult, {
      normalizeText: normalizeWhatsAppPayloadTextPreservingIndentation,
    });
  const text = normalizedReply.text ?? "";
  const textChunks = resolveTextChunksWithFallback(
    text,
    markdownToWhatsAppChunks(text, textLimit, tableMode, chunkMode),
  );
  const mediaList = normalizedReply.mediaUrls ?? [];

  const quoteFirstOnly =
    isSingleUseReplyToMode(transport.replyToMode ?? "off") && !hasExplicitReplyTarget(replyResult);
  const getQuote = () => {
    if (!replyResult.replyToId || (quoteFirstOnly && sendResults.length > 0)) {
      return undefined;
    }
    // Use replyToId (not msg.event.id) so batched payloads quote the correct
    // per-message target.  Look up cached metadata for the specific
    // message being quoted — msg.payload.body may be a combined batch body.
    const cached = lookupInboundMessageMeta(
      transport.accountId,
      transport.chatJid,
      replyResult.replyToId,
    );
    return buildQuotedMessageOptions({
      messageId: replyResult.replyToId,
      remoteJid: transport.chatJid,
      fromMe: cached?.fromMe ?? false,
      participant: cached?.participant ?? (isGroupConversation ? transport.senderJid : undefined),
      messageText: cached?.body ?? "",
      media: cached?.media,
    });
  };

  const send = async <T>(fn: () => Promise<T>, kind: WhatsAppSendKind, mediaUrl?: string) => {
    try {
      // The attached socket owns reconnect retries; do not restart its exhausted send loop.
      return await fn();
    } catch (error: unknown) {
      if (
        isChannelPartialDeliveryError(error) ||
        sendResults.some((result) => result.providerAccepted)
      ) {
        throw preserveAcceptedDeliveryError(error, kind, mediaUrl);
      }
      throw error;
    }
  };

  const sendText = async (chunk: string) => {
    rememberSendResult(await send(() => transport.reply(chunk, getQuote()), "text"));
  };

  if (mediaList.length === 0 && textChunks.length) {
    for (const chunk of textChunks) {
      await sendText(chunk);
    }
    const delivery = finishDelivery();
    const logPayload = {
      correlationId: transport.correlationId ?? newConnectionId(),
      connectionId: connectionId ?? null,
      to: conversationId,
      from: transport.recipientJid,
      textLength: text.length,
      mediaSizeBytes: null,
      mediaKind: null,
      durationMs: Date.now() - replyStarted,
    };
    if (delivery.providerAccepted) {
      replyLogger.info(logPayload, "auto-reply sent (text)");
    } else {
      replyLogger.warn(logPayload, "auto-reply text was not accepted by WhatsApp provider");
    }
    return delivery;
  }

  const remainingText = [...textChunks];

  const leadingCaption = remainingText.shift() || "";
  // Failure logs name the step, never the raw error, which can carry the media source.
  let mediaStep: "loading" | "preparing" | "uploading" = "loading";
  await sendMediaWithLeadingCaption({
    mediaUrls: mediaList,
    caption: leadingCaption,
    send: async ({ mediaUrl, caption }) => {
      mediaStep = "loading";
      // Keep raw localRoots ([] still denies local reads); only add the remote deny list.
      const loaded = await loadWebMedia(mediaUrl, {
        maxBytes: resolveChannelMediaLimit({
          cfg: params.loadMediaConfig?.() ?? params.cfg,
          channel: "whatsapp",
          accountId: transport.accountId,
          direction: "outbound",
        }).maxBytes,
        localRoots: params.mediaLocalRoots,
        ssrfPolicy: buildOutboundMediaLoadOptions({ mediaAccess: params.mediaAccess }).ssrfPolicy,
      });
      mediaStep = "preparing";
      const media = await prepareWhatsAppOutboundMedia(loaded, mediaUrl);
      mediaStep = "uploading";
      const mediaContent =
        media.kind === "image"
          ? { image: media.buffer, caption }
          : media.kind === "audio"
            ? { audio: media.buffer, ptt: true }
            : media.kind === "video"
              ? { video: media.buffer, caption }
              : { document: media.buffer, fileName: media.fileName, caption };
      rememberSendResult(
        await send(
          () => transport.sendMedia({ ...mediaContent, mimetype: media.mimetype }, getQuote()),
          "media",
          mediaUrl,
        ),
        mediaUrl,
      );
      if (media.kind === "audio" && caption) {
        await sendText(caption);
      }
      replyLogger.info(
        {
          correlationId: transport.correlationId ?? newConnectionId(),
          connectionId: connectionId ?? null,
          to: conversationId,
          from: transport.recipientJid,
          textLength: caption?.length ?? 0,
          mediaSizeBytes: media.buffer.length,
          mediaKind: media.kind,
          durationMs: Date.now() - replyStarted,
        },
        "auto-reply sent (media)",
      );
    },
    onError: async ({ error, mediaUrl, caption, isFirst }) => {
      if (acceptedMediaUrls.has(mediaUrl)) {
        // Earlier accepted uploads do not make a genuinely rejected trailing upload successful.
        throw preserveAcceptedDeliveryError(error);
      }
      // Preparing converts audio to a voice note; a missing ffmpeg is the common cause.
      const ffmpegHint = mediaStep === "preparing" ? missingFfmpegHint() : undefined;
      whatsappOutboundLog.error(
        `Failed sending web media to ${conversationId} while ${mediaStep}${ffmpegHint ? `: ${ffmpegHint}` : ""}`,
      );
      replyLogger.warn({ to: conversationId, step: mediaStep }, "failed to send web media reply");
      // A failed trailing attachment needs its own warning after earlier accepted media.
      const fallbackText = isFirst
        ? [caption ?? "", "⚠️ Media failed."].filter(Boolean).join("\n")
        : "⚠️ Media unavailable.";
      whatsappOutboundLog.warn(
        isFirst
          ? `Media skipped; sent text-only to ${conversationId}`
          : `Trailing media failed; sent warning to ${conversationId}`,
      );
      await sendText(fallbackText);
    },
  });

  for (const chunk of remainingText) {
    await sendText(chunk);
  }
  return finishDelivery();
}

function missingFfmpegHint(): string | undefined {
  try {
    resolveFfmpegBin();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
