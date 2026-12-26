import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
  type MessageReceiptSourceResult,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  listWhatsAppSendResultMessageIds,
  mergeWhatsAppAcceptedSendError,
  rememberWhatsAppAcceptedSend,
  rememberWhatsAppPartialSend,
  type WhatsAppSendKind,
  type WhatsAppSendResult,
} from "../inbound/send-result.js";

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

export function createReplyDeliveryResults(
  accountId: string,
  onMediaAccepted?: (mediaUrl: string) => void,
) {
  const sendResults: WhatsAppSendResult[] = [];
  const acceptedMediaUrls = new Set<string>();
  const recordMediaAccepted = (mediaUrl: string) => {
    acceptedMediaUrls.add(mediaUrl);
    onMediaAccepted?.(mediaUrl);
  };
  const finishDelivery = () => {
    const receipt = createWhatsAppReplyDeliveryReceipt(sendResults);
    return {
      results: sendResults,
      receipt,
      providerAccepted: sendResults.some((accepted) => accepted.providerAccepted),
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
        accountId,
        result,
        results: sendResults,
      });
    } catch (error: unknown) {
      if (sendResults.some((accepted) => accepted.providerAccepted)) {
        throw preserveAcceptedDeliveryError(error, result.kind);
      }
      throw error;
    } finally {
      if (mediaUrl && sendResults.includes(result)) {
        recordMediaAccepted(mediaUrl);
      }
    }
  };
  const send = async (
    fn: () => Promise<WhatsAppSendResult>,
    kind: WhatsAppSendKind,
    mediaUrl?: string,
  ) => {
    let result: WhatsAppSendResult;
    try {
      result = await fn();
    } catch (error: unknown) {
      if (
        isChannelPartialDeliveryError(error) ||
        sendResults.some((accepted) => accepted.providerAccepted)
      ) {
        throw preserveAcceptedDeliveryError(error, kind, mediaUrl);
      }
      throw error;
    }
    rememberSendResult(result, mediaUrl);
  };

  return {
    send,
    finishDelivery,
    hasAcceptedSend: () => sendResults.length > 0,
    hasAcceptedMedia: (url: string) => acceptedMediaUrls.has(url),
    preserveAcceptedDeliveryError,
  };
}
