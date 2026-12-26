import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import {
  appendReplyMediaFailures,
  type ReplyMediaFailure,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveSmsMediaRefusal } from "./media.js";

type SmsReplyTarget = Omit<Parameters<typeof sendDurableMessageBatch>[0], "payloads">;

/** Splits a reply so its text never waits for, or fails with, its attachments. */
export function splitSmsReply({ replyToId: _replyToId, mediaUrls, ...payload }: ReplyPayload) {
  const urls = new Set([...(mediaUrls ?? []), payload.mediaUrl].filter(Boolean));
  const { text, presentation, interactive, channelData, ...media } = payload;
  return {
    // Core resends an interrupted text only when it carries nothing but text.
    text: urls.size > 0 ? { text, presentation, interactive, channelData } : payload,
    media: Array.from(urls, (mediaUrl) => ({ ...media, mediaUrl })),
  };
}

export const isHeldByDeliveryQueue = (error: unknown) =>
  isRecord(error) && error.queueCustody === "held";

const queueReply = (target: SmsReplyTarget, payload: ReplyPayload) =>
  sendDurableMessageBatch({
    ...target,
    payloads: [payload],
    durability: "best_effort",
    retryAmbiguousFinalText: true,
  });

export async function sendSmsReplyText(target: SmsReplyTarget, payload: ReplyPayload) {
  const result = await queueReply(target, payload);
  if (result.status === "failed" || result.status === "partial_failed") {
    throw result.error;
  }
  return { visibleReplySent: result.status === "sent" };
}

/** Queues each attachment on its own and tells the recipient which ones cannot arrive. */
export async function sendSmsReplyMedia(
  target: SmsReplyTarget,
  media: readonly ReplyPayload[],
  log?: { warn?: (message: string) => void },
) {
  const failures: ReplyMediaFailure[] = [];
  for (const payload of media) {
    const result = await queueReply(target, payload);
    if (result.status !== "failed") {
      continue;
    }
    const code =
      resolveSmsMediaRefusal(result.error) ??
      (isHeldByDeliveryQueue(result.error) ? undefined : "delivery-failed");
    log?.warn?.(`SMS reply attachment not confirmed: ${code ?? "left to the delivery queue"}`);
    if (code) {
      failures.push({ code, kind: "document", label: "Attachment" });
    }
  }
  const note = appendReplyMediaFailures(undefined, failures);
  if (note) {
    await queueReply(target, { text: note });
  }
  // Counts as answered even while the queue retries, or core would send it again.
  return { visibleReplySent: media.length > 0 };
}
