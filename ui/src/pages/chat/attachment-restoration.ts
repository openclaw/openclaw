import { isNativeAudioMime } from "@openclaw/media-core/constants";
import { HEADERLESS_CSV_MIME_TYPE } from "@openclaw/media-core/mime";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { generateUUID } from "../../lib/uuid.ts";

const RESTORED_ATTACHMENT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;

export function restoreRecordingIntent(
  type: unknown,
  mimeType: string,
  revision?: unknown,
): Pick<ChatAttachment, "recordedAudio" | "recordingRevision"> {
  return type === "native-audio" && isNativeAudioMime(mimeType)
    ? {
        recordedAudio: true,
        ...(typeof revision === "string" ? { recordingRevision: revision } : {}),
      }
    : {};
}

export function restoreChatApiAttachments(attachments?: readonly unknown[]): ChatAttachment[] {
  return (attachments ?? []).flatMap((value) => {
    const attachment = asOptionalObjectRecord(value);
    if (!attachment) {
      return [];
    }
    const mimeType = typeof attachment.mimeType === "string" ? attachment.mimeType.trim() : "";
    const content = typeof attachment.content === "string" ? attachment.content : "";
    if (
      (mimeType !== HEADERLESS_CSV_MIME_TYPE &&
        !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mimeType)) ||
      !RESTORED_ATTACHMENT_BASE64.test(content)
    ) {
      return [];
    }
    return [
      {
        id: generateUUID(),
        dataUrl: `data:${mimeType};base64,${content}`,
        mimeType,
        ...restoreRecordingIntent(attachment.type, mimeType, attachment.recordingRevision),
        ...(attachment.origin === "paste" || attachment.origin === "file"
          ? { origin: attachment.origin }
          : {}),
        fileName: typeof attachment.fileName === "string" ? attachment.fileName : undefined,
      },
    ];
  });
}
