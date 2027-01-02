import { base64ToBytes } from "../../lib/bytes-base64.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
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
      ? new TextDecoder().decode(base64ToBytes(payload))
      : decodeURIComponent(payload.replace(/\+/g, "%20"));
  } catch {
    return null;
  }
}

export function readPastedText(attachment: ChatAttachment): string | null {
  const dataUrl = getChatAttachmentDataUrl(attachment);
  return dataUrl ? readTextFromDataUrl(dataUrl) : null;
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
): { text: string; attachments: T[]; pastedText?: T[] } {
  let text = message;
  const remaining: T[] = [];
  let pastedText: T[] | undefined;
  for (const attachment of attachments) {
    const pasted = isPastedTextAttachment(attachment) ? readPastedText(attachment) : null;
    if (pasted === null) {
      remaining.push(attachment);
    } else {
      (pastedText ??= []).push(attachment);
      text = appendPastedTextToDraft(text, pasted);
    }
  }
  return { text, attachments: remaining, pastedText };
}
