import type {
  ChatAttachment,
  ChatGoalDraftMode,
  ChatReplyTarget,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import { storeGoalDraft } from "../../lib/chat/goal-draft.ts";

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
    goalMode?.action === "edit" ? storeGoalDraft(goalMode) : (goalMode ?? null),
    mentions ?? [],
    replyTarget
      ? [
          replyTarget.messageId,
          replyTarget.text,
          replyTarget.senderLabel ?? null,
          replyTarget.sourceMessageId ?? null,
        ]
      : null,
    attachmentMetadata(attachments),
    goalMode?.action === "edit" ? attachmentMetadata(goalMode.previousDraft.chatAttachments) : null,
  ]);
}

export function chatAttachmentPayloadSignature(
  attachments: readonly ChatAttachment[],
  goalMode?: ChatGoalDraftMode | null,
): string {
  const originals =
    goalMode?.action === "edit" ? goalMode.previousDraft.chatAttachments : undefined;
  const activeIds = originals?.length ? new Set(attachments.map(({ id }) => id)) : undefined;
  return JSON.stringify([
    attachmentMetadata(attachments),
    attachmentMetadata(originals?.filter(({ id }) => !activeIds?.has(id))),
  ]);
}

function attachmentMetadata(attachments: readonly ChatAttachment[] = []) {
  return attachments.map((attachment) => [
    attachment.id,
    attachment.mimeType,
    attachment.origin ?? null,
    attachment.fileName ?? "",
    attachment.sizeBytes ?? -1,
    attachment.browserAnnotation ?? null,
    attachment.selectionAnnotation ?? null,
    attachment.workContext ?? null,
  ]);
}
