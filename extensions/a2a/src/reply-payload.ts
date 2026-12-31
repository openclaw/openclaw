import {
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";

export function filterA2aReplyPayload(payload: ReplyPayload): ReplyPayload | null {
  return isHostNoticePayload(payload) || !isReplyPayloadTerminalContent(payload) ? null : payload;
}

export function dropEmptyTaskSend(payload: ReplyPayload): ReplyPayload {
  if (payload.text?.trim() || payload.presentation || !payload.channelData?.a2a) {
    return payload;
  }
  const { a2a: _sendId, ...channelData } = payload.channelData;
  return { ...payload, channelData };
}
