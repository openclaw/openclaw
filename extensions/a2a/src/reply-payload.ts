import {
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";

export function filterA2aReplyPayload(payload: ReplyPayload): ReplyPayload | null {
  return isHostNoticePayload(payload) || !isReplyPayloadTerminalContent(payload) ? null : payload;
}

export function dropSendIdWithoutContent(payload: ReplyPayload): ReplyPayload {
  if (!payload.channelData?.a2a || payload.text?.trim() || payload.presentation) {
    return payload;
  }
  const { channelData: _channelData, ...content } = payload;
  return content;
}
