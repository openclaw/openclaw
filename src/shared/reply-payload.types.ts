import type { OutboundLocation } from "../channels/location.js";
import type {
  InteractiveReply,
  MessagePresentation,
  ReplyPayloadDelivery,
} from "../interactive/payload.js";
import type { ProviderFailure } from "./provider-failure-notice.js";

export type ReplyMediaAttachment = {
  type?: "image" | "audio" | "video" | "file";
  path?: string;
  url?: string;
  mediaUrl?: string;
  filePath?: string;
  mimeType?: string;
  name?: string;
  sizeBytes?: number;
  durationMs?: number;
  width?: number;
  height?: number;
  trustedLocalMedia?: boolean;
};

export type ReplyPayloadTtsSupplement = {
  spokenText: string;
  visibleTextAlreadyDelivered?: boolean;
};

export type ReplyPayload = {
  text?: string;
  textMode?: "delta";
  fallbackText?: {
    text: string;
    replacesPayloadIndex?: number;
  };
  mediaUrl?: string;
  mediaUrls?: string[];
  attachments?: ReplyMediaAttachment[];
  trustedLocalMedia?: boolean;
  sensitiveMedia?: boolean;
  presentation?: MessagePresentation;
  presentationTextMode?: "fallback";
  delivery?: ReplyPayloadDelivery;
  /**
   * @deprecated Use presentation.
   *
   * Internal legacy representation used by existing approval/reply helpers during migration.
   */
  interactive?: InteractiveReply;
  btw?: {
    question: string;
  };
  replyToId?: string;
  replyToTag?: boolean;
  replyToCurrent?: boolean;
  audioAsVoice?: boolean;
  videoAsNote?: boolean;
  location?: OutboundLocation;
  spokenText?: string;
  ttsSupplement?: ReplyPayloadTtsSupplement;
  isError?: boolean;
  failure?: ProviderFailure;
  isReasoning?: boolean;
  isCommentary?: boolean;
  isReasoningSnapshot?: boolean;
  isCompactionNotice?: boolean;
  isFallbackNotice?: boolean;
  isStatusNotice?: boolean;
  channelData?: Record<string, unknown>;
};
