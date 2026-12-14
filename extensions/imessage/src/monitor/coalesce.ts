import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { IMessageAttachment, IMessagePayload } from "./types.js";

const MAX_COALESCED_TEXT_CHARS = 4000;
const MAX_COALESCED_ATTACHMENTS = 20;
const MAX_COALESCED_ENTRIES = 10;

const parts = new WeakMap<IMessagePayload, IMessagePayload[]>();

export function iMessageHistoryParts(message: IMessagePayload) {
  return parts.get(message) ?? [{ id: message.id, guid: message.guid, text: message.text }];
}

export function combineIMessagePayloads(
  payloads: IMessagePayload[],
  source: "incoming" | "history" = "incoming",
): IMessagePayload {
  if (payloads.length === 0) {
    throw new Error("combineIMessagePayloads: cannot combine empty payloads");
  }
  const first = expectDefined(payloads[0], "first iMessage payload to coalesce");
  if (payloads.length === 1) {
    return first;
  }

  const seenTexts = new Set<string>();
  const textParts: string[] = [];
  const historyParts: IMessagePayload[] | undefined = source === "incoming" ? [] : undefined;
  const allAttachments: IMessageAttachment[] = [];
  let textLength = 0;
  let latestCreatedAt: string | undefined;
  let reply: IMessagePayload | undefined;
  let payloadIndex = 0;
  for (const payload of payloads) {
    const keepContent =
      payloadIndex < MAX_COALESCED_ENTRIES - 1 || payloadIndex === payloads.length - 1;
    payloadIndex += 1;
    const createdAt = payload.created_at;
    if (createdAt && (latestCreatedAt === undefined || createdAt > latestCreatedAt)) {
      latestCreatedAt = createdAt;
    }
    if (!reply && (payload.thread_originator_guid != null || payload.reply_to_guid != null)) {
      reply = payload;
    }

    if (!keepContent) {
      continue;
    }
    const raw = payload.text ?? "";
    const text = source === "incoming" ? raw.trim() : raw;
    historyParts?.push({
      id: payload.id,
      guid: payload.guid,
      text: text.slice(0, MAX_COALESCED_TEXT_CHARS + 1),
    });
    if (text && textLength <= MAX_COALESCED_TEXT_CHARS) {
      const normalized = seenTexts.size > 0 ? text.toLowerCase() : undefined;
      if (normalized === undefined || !seenTexts.has(normalized)) {
        const separatorLength = textParts.length > 0 ? 1 : 0;
        const part = text.slice(0, MAX_COALESCED_TEXT_CHARS + 1 - textLength - separatorLength);
        textParts.push(part);
        textLength += separatorLength + part.length;
        if (textLength <= MAX_COALESCED_TEXT_CHARS) {
          seenTexts.add(normalized ?? text.toLowerCase());
        }
      }
    }
    if (allAttachments.length < MAX_COALESCED_ATTACHMENTS) {
      for (const attachment of payload.attachments ?? []) {
        allAttachments.push(attachment);
        if (allAttachments.length === MAX_COALESCED_ATTACHMENTS) {
          break;
        }
      }
    }
  }
  let combinedText = textParts.join(" ");
  if (textLength > MAX_COALESCED_TEXT_CHARS) {
    combinedText = `${sliceUtf16Safe(combinedText, 0, MAX_COALESCED_TEXT_CHARS)}…[truncated]`;
  }
  reply ??= first;

  const combined = {
    ...first,
    text: combinedText,
    attachments: allAttachments.length > 0 ? allAttachments : null,
    created_at: latestCreatedAt ?? first.created_at,
    thread_originator_guid: reply.thread_originator_guid ?? null,
    reply_to_guid: reply.reply_to_guid ?? null,
    reply_to_text: reply.reply_to_text ?? null,
    reply_to_sender: reply.reply_to_sender ?? null,
  };
  if (historyParts) {
    parts.set(combined, historyParts);
  }
  return combined;
}
