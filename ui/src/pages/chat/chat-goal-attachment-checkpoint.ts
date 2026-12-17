import type { ChatAttachment, ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import {
  cloneChatAttachmentForIndependentOwner,
  generateAttachmentId,
} from "./attachment-payload-store.ts";

export type GoalReadSlot = { id: string; file?: File; reservedBytes?: number };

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
      reads.map(({ id, file, reservedBytes }) => ({
        id: copies.get(id)?.id ?? generateAttachmentId(),
        file,
        reservedBytes,
      })),
    );
  }
  return { attachments: visible, goalMode: copy };
}
