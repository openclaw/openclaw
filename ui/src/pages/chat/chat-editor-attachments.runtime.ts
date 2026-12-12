import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import type { SessionsForkResult } from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { isStoredAttachment } from "../../lib/chat/composer-draft-store-codec.ts";
import { generateAttachmentId, releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";

const RESTORED_ATTACHMENT_MIME = /^[\w.+-]+\/[\w.+-]+(?:;[^,\r\n]*)?$/u;
const RESTORED_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
const RESTORED_ATTACHMENT_MAX_BASE64_CHARS = Math.ceil(RESTORED_ATTACHMENT_MAX_BYTES / 3) * 4;

export function replaceChatAttachmentsFromEditor(
  current: readonly ChatAttachment[],
  restored: NonNullable<SessionsForkResult["editorAttachments"]> = [],
): ChatAttachment[] {
  releaseChatAttachmentPayloads(current);
  return restored.flatMap((attachment): ChatAttachment[] => {
    const { mimeType, fileName } = attachment;
    if ("storedVideo" in attachment) {
      return !("data" in attachment) && isStoredAttachment(attachment)
        ? [
            {
              id: generateAttachmentId(),
              mimeType,
              fileName,
              sizeBytes: attachment.sizeBytes,
              storedVideo: attachment.storedVideo,
            },
          ]
        : [];
    }
    const { data } = attachment;
    return RESTORED_ATTACHMENT_MIME.test(mimeType) &&
      data.length <= RESTORED_ATTACHMENT_MAX_BASE64_CHARS &&
      isValidBase64(data) &&
      estimateBase64DecodedBytes(data) <= RESTORED_ATTACHMENT_MAX_BYTES
      ? [
          {
            id: generateAttachmentId(),
            mimeType,
            ...(fileName ? { fileName } : {}),
            dataUrl: `data:${mimeType};base64,${data}`,
          },
        ]
      : [];
  });
}
