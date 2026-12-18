import type { ReplyPayload } from "../auto-reply/reply-payload.js";

export type BlockReplyPayload = Pick<
  ReplyPayload,
  | "text"
  | "mediaUrls"
  | "attachments"
  | "audioAsVoice"
  | "trustedLocalMedia"
  | "sensitiveMedia"
  | "isReasoning"
  | "isCommentary"
  | "replyToId"
  | "replyToTag"
  | "replyToCurrent"
  | "presentation"
  | "presentationTextMode"
  | "channelData"
>;
