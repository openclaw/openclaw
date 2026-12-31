import {
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";

export function filterA2aReplyPayload(payload: ReplyPayload): ReplyPayload | null {
  return isHostNoticePayload(payload) || !isReplyPayloadTerminalContent(payload) ? null : payload;
}

export function limitToA2aDelivery(payload: ReplyPayload): ReplyPayload {
  const {
    channelData,
    interactive: _interactive,
    location: _location,
    audioAsVoice: _audioAsVoice,
    videoAsNote: _videoAsNote,
    ...deliverable
  } = payload;
  const readable =
    Boolean(deliverable.text?.trim() || deliverable.presentation) &&
    !deliverable.mediaUrl &&
    !deliverable.mediaUrls?.length;
  return readable && channelData?.a2a
    ? { ...deliverable, channelData: { a2a: channelData.a2a } }
    : deliverable;
}
