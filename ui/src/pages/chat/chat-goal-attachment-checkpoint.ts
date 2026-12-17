import type { ChatAttachment, ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  generateAttachmentId,
} from "./attachment-payload-store.ts";

export type GoalReadSlot = { id: string; file?: File; reservedBytes?: number };

export const goalEditAttachmentReads = new WeakMap<ChatGoalDraftMode, readonly GoalReadSlot[]>();

export function copyGoalComposerAttachments(
  attachments: readonly ChatAttachment[],
  goalMode: ChatGoalDraftMode | null | undefined,
) {
  const ids = new Map<string, string>();
  const copyId = (source: string) => {
    const existing = ids.get(source);
    if (existing) {
      return existing;
    }
    const id = generateAttachmentId();
    ids.set(source, id);
    return id;
  };
  const visible = cloneChatAttachmentsForIndependentOwner(attachments, copyId);
  if (goalMode?.action !== "edit") {
    return { attachments: visible, ...(goalMode ? { goalMode: { ...goalMode } } : {}) };
  }
  const { chatAttachments, ...previousInput } = goalMode.previousDraft;
  const copy = {
    ...goalMode,
    previousDraft: {
      ...previousInput,
      ...(chatAttachments
        ? { chatAttachments: cloneChatAttachmentsForIndependentOwner(chatAttachments, copyId) }
        : {}),
    },
  };
  const reads = goalEditAttachmentReads.get(goalMode);
  if (reads) {
    goalEditAttachmentReads.set(
      copy,
      reads.map(({ id, file, reservedBytes }) => ({ id: copyId(id), file, reservedBytes })),
    );
  }
  return { attachments: visible, goalMode: copy };
}
