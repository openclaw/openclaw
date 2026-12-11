import {
  captureChatWorkContext,
  formatChatWorkContext,
} from "../../../../../src/chat/work-context.js";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import {
  generateAttachmentId,
  registerChatAttachmentPayload,
} from "../attachment-payload-store.ts";
import type { ChatWorkContext } from "../chat-work-context.ts";
import { encodeTextAsDataUrl } from "./chat-attachment-text.ts";

// The text payload only carries the reference through local draft persistence;
// sends turn it into structured work context and never upload this file.
export function createChatWorkContextAttachment(context: ChatWorkContext): ChatAttachment {
  const workContext = captureChatWorkContext(context);
  const text = formatChatWorkContext(workContext);
  const file = new File([text], workContext.title || workContext.page, { type: "text/plain" });
  return registerChatAttachmentPayload({
    attachment: {
      id: generateAttachmentId(),
      mimeType: file.type,
      fileName: file.name,
      sizeBytes: file.size,
      workContext,
    },
    dataUrl: encodeTextAsDataUrl(text),
    file,
  });
}
