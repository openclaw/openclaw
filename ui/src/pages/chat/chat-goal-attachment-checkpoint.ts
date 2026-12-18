import type { ChatAttachment, ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import {
  cloneChatAttachmentForIndependentOwner,
  generateAttachmentId,
} from "./attachment-payload-store.ts";

export type AttachmentReadSelection = {
  file?: File;
  acquisitionSignal?: AbortSignal;
  reservedBytes?: number;
  browserAnnotation?: ChatAttachment["browserAnnotation"];
};

export type GoalReadSlot = { id: string; selection?: AttachmentReadSelection };

export const goalEditAttachmentReads = new WeakMap<ChatGoalDraftMode, readonly GoalReadSlot[]>();

export function copyGoalComposerAttachments(
  attachments: readonly ChatAttachment[],
  goalMode: ChatGoalDraftMode | null | undefined,
) {
  const copies = new Map<string, ChatAttachment>();
  const copyAttachment = (source: ChatAttachment) => {
    const existing = copies.get(source.id);
    if (existing) {
      return existing;
    }
    const copy = cloneChatAttachmentForIndependentOwner(source);
    copies.set(source.id, copy);
    return copy;
  };
  const visible = attachments.map(copyAttachment);
  if (goalMode?.action !== "edit") {
    return { attachments: visible, ...(goalMode ? { goalMode: { ...goalMode } } : {}) };
  }
  const { chatAttachments, ...previousInput } = goalMode.previousDraft;
  const copy = {
    ...goalMode,
    previousDraft: {
      ...previousInput,
      ...(chatAttachments ? { chatAttachments: chatAttachments.map(copyAttachment) } : {}),
    },
  };
  const reads = goalEditAttachmentReads.get(goalMode);
  if (reads) {
    goalEditAttachmentReads.set(
      copy,
      reads.map(({ id, selection }) => ({
        id: copies.get(id)?.id ?? generateAttachmentId(),
        selection: selection && { ...selection },
      })),
    );
  }
  return { attachments: visible, goalMode: copy };
}
