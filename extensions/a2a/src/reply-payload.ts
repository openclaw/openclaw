import {
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function filterA2aReplyPayload(payload: ReplyPayload): ReplyPayload | null {
  return isHostNoticePayload(payload) || !isReplyPayloadTerminalContent(payload) ? null : payload;
}

export function isSendIdOnly(channelData: NonNullable<ReplyPayload["channelData"]>): boolean {
  const marker = channelData.a2a;
  return (
    Object.keys(channelData).length === 1 &&
    isRecord(marker) &&
    Object.keys(marker).length === 1 &&
    typeof marker.sendId === "string"
  );
}

export function dropSendIdWithoutContent(payload: ReplyPayload): ReplyPayload {
  if (!payload.channelData?.a2a || payload.text?.trim() || payload.presentation) {
    return payload;
  }
  const { channelData: _channelData, ...content } = payload;
  return content;
}
