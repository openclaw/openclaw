import { base64ToBytes } from "../../lib/bytes-base64.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import { readHumanMentions, updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";

export function isPastedTextAttachment(
  attachment: Pick<ChatAttachment, "mimeType" | "fileName" | "origin">,
): boolean {
  const { mimeType, origin, fileName } = attachment;
  return (
    mimeType.split(";", 1)[0]?.trim().toLowerCase() === "text/plain" &&
    (origin === "paste" || (origin === undefined && /^pasted-text-\d+\.txt$/.test(fileName ?? "")))
  );
}

function readTextFromDataUrl(dataUrl: string): string | null {
  const match = /^data:([^,]*),(.*)$/s.exec(dataUrl);
  if (!match) {
    return null;
  }
  const metadata = match[1]!;
  const payload = match[2]!;
  try {
    return metadata.toLowerCase().includes(";base64")
      ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(base64ToBytes(payload))
      : decodeURIComponent(payload.replace(/\+/g, "%20"));
  } catch {
    return null;
  }
}

export function readPastedText(attachment: ChatAttachment): string | null {
  const dataUrl = getChatAttachmentDataUrl(attachment);
  return dataUrl ? readTextFromDataUrl(dataUrl) : null;
}

function readCardMentions(attachment: ChatAttachment, text: string): readonly HumanMention[] {
  return (readHumanMentions(text, attachment.mentions) ?? []).map(({ profileId, start, end }) => ({
    profileId,
    start,
    end,
  }));
}

export function readPastedTextMentions(
  attachment: ChatAttachment,
  decodedText?: string,
): readonly HumanMention[] {
  if (!isPastedTextAttachment(attachment) || !attachment.mentions?.length) {
    return [];
  }
  const text = decodedText ?? readPastedText(attachment);
  return text === null ? [] : readCardMentions(attachment, text);
}

export function countPastedTextMentions(attachments: readonly ChatAttachment[]): number {
  return attachments.reduce(
    (count, attachment) =>
      count + (isPastedTextAttachment(attachment) ? (attachment.mentions?.length ?? 0) : 0),
    0,
  );
}

export function appendPastedTextToDraft(draft: string, text: string): string {
  if (!draft.trim()) {
    return text;
  }
  return `${draft.replace(/\s+$/u, "")}\n\n${text}`;
}

export function foldPastedTextAttachments<T extends ChatAttachment>(
  message: string,
  attachments: readonly T[],
  mentions: readonly HumanMention[] = [],
): { text: string; attachments: T[]; mentions: readonly HumanMention[] } {
  let text = message;
  let foldedMentions = mentions;
  const remaining: T[] = [];
  for (const attachment of attachments) {
    const pasted = isPastedTextAttachment(attachment) ? readPastedText(attachment) : null;
    if (pasted === null) {
      remaining.push(attachment);
    } else {
      const next = appendPastedTextToDraft(text, pasted);
      const offset = next.length - pasted.length;
      foldedMentions = [
        ...updateHumanMentions(text, next, foldedMentions, {
          value: text,
          start: offset === 0 ? 0 : offset - 2,
          end: text.length,
          inputType: "insertFromPaste",
        }),
        ...readCardMentions(attachment, pasted).map((mention) => ({
          profileId: mention.profileId,
          start: mention.start + offset,
          end: mention.end + offset,
        })),
      ];
      text = next;
    }
  }
  return { text, attachments: remaining, mentions: foldedMentions };
}
