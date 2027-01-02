import type { ReplyPayload } from "../shared/reply-payload.types.js";

export type MessagingToolSend = {
  tool: string;
  provider: string;
  accountId?: string;
  to?: string;
  threadId?: string;
  threadImplicit?: boolean;
  threadSuppressed?: boolean;
  text?: string;
  mediaUrls?: string[];
  hasRichContent?: true;
  /**
   * Comparison digest of a `text` a bounded retention holder had to drop.
   * Reply dedupe (`reply-payloads-dedupe.ts`) recognizes an already-delivered
   * reply by comparing this send's exported `text`; a producer that drops the
   * body to stay inside its retention budget keeps route-scoped exact-repeat
   * suppression working by exporting this digest in its place. Digest of
   * `text.trim()`; case, emoji and internal whitespace remain significant.
   */
  textComparisonDigest?: string;
  sourceReplyFinal?: boolean;
  partialDelivery?: true;
  allMediaDelivered?: boolean;
};

export type MessagingToolSourceReplyPayload = Pick<
  ReplyPayload,
  | "audioAsVoice"
  | "attachments"
  | "channelData"
  | "interactive"
  | "mediaUrl"
  | "mediaUrls"
  | "presentation"
  | "text"
  | "trustedLocalMedia"
> & {
  idempotencyKey?: string;
  transcriptOwner?: true;
  sourceReplyFinal?: boolean;
  toolAuthored?: true;
  toolAuthoredForToolCallId?: string;
  toolAuthoredForTurnId?: string;
};
