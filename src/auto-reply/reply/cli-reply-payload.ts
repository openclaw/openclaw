import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import {
  addReplyPayloadMediaFailures,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import { parseReplyDirectives } from "./reply-directives.js";

export function prepareCliReplyPayload(
  text: string,
  currentMessageId?: string,
  assistantMessageIndex?: number,
  currentInputMediaSends?: MessagingToolSend[],
): ReplyPayload {
  const parsed = parseReplyDirectives(text, { currentMessageId });
  const reply: ReplyPayload = {
    text: parsed.text,
    mediaUrls: parsed.mediaUrls,
    replyToId: parsed.replyToId,
    replyToCurrent: parsed.replyToCurrent,
    ...(parsed.replyToTag ? { replyToTag: true } : {}),
    audioAsVoice: parsed.audioAsVoice,
  };
  addReplyPayloadMediaFailures(reply, parsed.mediaFailures);
  if (assistantMessageIndex !== undefined || currentInputMediaSends?.length) {
    setReplyPayloadMetadata(reply, {
      ...(assistantMessageIndex !== undefined ? { assistantMessageIndex } : {}),
      ...(currentInputMediaSends?.length ? { currentInputMediaSends } : {}),
    });
  }
  return reply;
}
