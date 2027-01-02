import type {
  ChatAttachment,
  ChatGoalDraftMode,
  ChatInputDraft,
  ChatReplyTarget,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import type { ChatInputRecall } from "./input-history.ts";

export const goalEditDrafts = new WeakMap<
  ChatGoalDraftMode,
  ChatInputDraft & { chatInputRecall?: ChatInputRecall; chatAttachments: ChatAttachment[] }
>();

export function normalizeChatComposerDraft(value: string): string {
  return value.trim().length === 0 ? "" : value;
}

export function chatAttachmentDraftSignature(
  text: string,
  attachments: readonly ChatAttachment[],
  goalMode?: ChatGoalDraftMode | null,
  mentions?: readonly HumanMention[],
  replyTarget?: ChatReplyTarget | null,
): string {
  return JSON.stringify([
    text,
    goalMode ?? null,
    mentions ?? [],
    replyTarget
      ? [
          replyTarget.messageId,
          replyTarget.text,
          replyTarget.senderLabel ?? null,
          replyTarget.sourceMessageId ?? null,
        ]
      : null,
    attachments.map((attachment) => [
      attachment.id,
      attachment.mimeType,
      attachment.origin ?? null,
      attachment.recordedAudio ?? false,
      attachment.recordingRevision ?? null,
      attachment.recordingTarget ?? null,
      attachment.fileName ?? "",
      attachment.sizeBytes ?? -1,
      attachment.browserAnnotation ?? null,
      attachment.selectionAnnotation ?? null,
    ]),
  ]);
}
