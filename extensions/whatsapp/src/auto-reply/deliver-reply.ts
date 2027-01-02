import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import {
  buildOutboundMediaLoadOptions,
  resolveFfmpegBin,
  type OutboundMediaAccess,
} from "openclaw/plugin-sdk/media-runtime";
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
import { WhatsAppGifConversionError, WhatsAppGifTooLargeError } from "../gif-transcode.js";
import { withWhatsAppLogicalDeliveryActivity } from "../inbound/send-result.js";
import type { AdmittedWebInboundMessage } from "../inbound/types.js";
import {
  type DeliverableWhatsAppOutboundPayload,
  normalizeWhatsAppOutboundPayload,
  normalizeWhatsAppPayloadTextPreservingIndentation,
  prepareWhatsAppOutboundMedia,
} from "../outbound-media-contract.js";
import {
  buildQuotedMessageOptions,
  lookupInboundMessageMeta,
  withCachedQuotedMessage,
} from "../quoted-message.js";
import { newConnectionId } from "../reconnect.js";
import { markdownToWhatsAppChunks } from "../targets-runtime.js";
import { whatsappOutboundLog } from "./loggers.js";
import { createReplyDeliveryResults } from "./reply-delivery-results.js";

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

type WhatsAppReplyDeliveryParams = {
  replyResult: ReplyPayload;
  normalizedReplyResult?: DeliverableWhatsAppOutboundPayload<ReplyPayload>;
  transport: WhatsAppReplyTransportContext;
  mediaLocalRoots?: readonly string[];
  mediaAccess?: OutboundMediaAccess;
  maxMediaBytes: number;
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
  const { replyResult, transport, maxMediaBytes, textLimit, replyLogger, connectionId } = params;
  const conversationId = transport.conversationId;
  const isGroupConversation = transport.conversationKind === "group";
  const replyStarted = Date.now();
  const { send, finishDelivery, hasAcceptedSend, hasAcceptedMedia, preserveAcceptedDeliveryError } =
    createReplyDeliveryResults(transport.accountId, params.onMediaAccepted);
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
  const withQuote = async <T>(
    sendQuote: (options: Parameters<typeof transport.reply>[1]) => Promise<T>,
  ): Promise<T> => {
    if (!replyResult.replyToId || (quoteFirstOnly && hasAcceptedSend())) {
      return await sendQuote(undefined);
    }
    const cached = lookupInboundMessageMeta(
      transport.accountId,
      transport.chatJid,
      replyResult.replyToId,
    );
    return await withCachedQuotedMessage(
      {
        accountId: transport.accountId,
        targetJid: transport.chatJid,
        messageId: replyResult.replyToId,
        cached: cached ? { ...cached, remoteJid: transport.chatJid } : undefined,
      },
      async (key) =>
        await sendQuote(
          buildQuotedMessageOptions(
            {
              ...key,
              messageId: key?.id,
              participant:
                key?.participant ?? (isGroupConversation ? transport.senderJid : undefined),
            },
            key,
          ),
        ),
    );
  };

  const sendText = async (chunk: string) => {
    await send(() => withQuote((quote) => transport.reply(chunk, quote)), "text");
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
  let mediaStep: "loading" | "preparing" | "uploading" = "loading";
  await sendMediaWithLeadingCaption({
    mediaUrls: mediaList,
    caption: leadingCaption,
    send: async ({ mediaUrl, caption }) => {
      mediaStep = "loading";
      const loaded = await loadWebMedia(mediaUrl, {
        maxBytes: maxMediaBytes,
        localRoots: params.mediaLocalRoots,
        ssrfPolicy: buildOutboundMediaLoadOptions({ mediaAccess: params.mediaAccess }).ssrfPolicy,
      });
      mediaStep = "preparing";
      const media = await prepareWhatsAppOutboundMedia(loaded, mediaUrl, {
        maxBytes: maxMediaBytes,
      });
      mediaStep = "uploading";
      const mediaContent =
        media.kind === "image"
          ? { image: media.buffer, caption }
          : media.kind === "audio"
            ? { audio: media.buffer, ptt: true }
            : media.kind === "video"
              ? {
                  video: media.buffer,
                  caption,
                  ...(media.gifPlayback ? { gifPlayback: true } : {}),
                }
              : { document: media.buffer, fileName: media.fileName, caption };
      await send(
        () =>
          withQuote((quote) =>
            transport.sendMedia({ ...mediaContent, mimetype: media.mimetype }, quote),
          ),
        "media",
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
      if (hasAcceptedMedia(mediaUrl)) {
        throw preserveAcceptedDeliveryError(error);
      }
      const ffmpegHint = mediaStep === "preparing" ? missingFfmpegHint() : undefined;
      whatsappOutboundLog.error(
        `Failed sending web media to ${conversationId} while ${mediaStep}${ffmpegHint ? `: ${ffmpegHint}` : ""}`,
      );
      replyLogger.warn({ to: conversationId, step: mediaStep }, "failed to send web media reply");
      const mediaFailure =
        error instanceof WhatsAppGifTooLargeError
          ? "⚠️ Media failed: the GIF converted to an MP4 larger than the WhatsApp media size limit. Send a smaller or shorter GIF, or an MP4 that fits."
          : error instanceof WhatsAppGifConversionError
            ? "⚠️ Media failed: the GIF could not be converted for WhatsApp. Send it as an MP4, or as a document."
            : isFirst
              ? "⚠️ Media failed."
              : "⚠️ Media unavailable.";
      const fallbackText = isFirst
        ? [caption ?? "", mediaFailure].filter(Boolean).join("\n")
        : mediaFailure;
      try {
        await sendText(fallbackText);
      } catch (fallbackError) {
        if (mediaStep !== "uploading" || isChannelPartialDeliveryError(fallbackError)) {
          throw fallbackError;
        }
        const failure = new AggregateError(
          [error, fallbackError],
          "WhatsApp media and text fallback failed",
          { cause: fallbackError },
        );
        if (
          error instanceof PlatformMessageNotDispatchedError &&
          fallbackError instanceof PlatformMessageNotDispatchedError
        ) {
          throw new PlatformMessageNotDispatchedError(failure.message, {
            cause: failure,
            retryable:
              error.retryWhenConnected && fallbackError.retryWhenConnected
                ? "when_connected"
                : error.retryable && fallbackError.retryable,
          });
        }
        throw failure;
      }
      whatsappOutboundLog.warn(
        isFirst
          ? `Media skipped; sent text-only to ${conversationId}`
          : `Trailing media failed; sent warning to ${conversationId}`,
      );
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
