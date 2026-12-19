import type { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import type { ChatAuthorAvatarProps } from "./chat-author-avatar-view.tsx";
import type { MessageReplyTarget } from "./chat-message-markdown.types.ts";

export type ReplyPreview = MessageReplyTarget & {
  sourceMessageId: string;
  sender?: ReturnType<typeof normalizeMessage>["sender"];
  turnRunId?: string;
  agentAvatar?: ChatAuthorAvatarProps["agentAvatar"];
};

type ReplyStatusPreview = { pending: true } | { missing: true } | { oversized: true };

export type ReplyPreviewLookup = (
  replyToId: string,
) => ReplyPreview | ReplyStatusPreview | undefined;
