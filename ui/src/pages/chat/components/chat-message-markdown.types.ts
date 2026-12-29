import type { ChatReplyTarget } from "../../../lib/chat/chat-types.ts";
import type { AssistantMessageExpansionState } from "../chat-message-recovery.ts";

export type MessageReplyTarget = ChatReplyTarget;

export type MessageActionDetails = {
  pluginMessageId?: string;
  copyMarkdown?: string;
  textIncomplete?: boolean;
  markdown?: string;
  readAloudText?: string;
  fullMessage?: { messageId: string; state: AssistantMessageExpansionState | undefined };
  replyTarget?: MessageReplyTarget;
  reactionMessageId?: string;
};
