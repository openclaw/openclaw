import type { ChatAttachment, ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";

export function composerRetainedAttachments(
  visible: readonly ChatAttachment[],
  goal?: ChatGoalDraftMode | null,
): ChatAttachment[] {
  const originals = goal?.action === "edit" ? (goal.previousDraft.chatAttachments ?? []) : [];
  return [
    ...new Map(
      [...visible, ...originals].map((attachment) => [attachment.id, attachment]),
    ).values(),
  ];
}

export type AttachmentPayload = {
  blob?: Blob;
  dataUrl?: string;
  previewUrl?: string;
  videoPoster?: {
    controller: AbortController;
    promise: Promise<string | null>;
    url?: string;
  };
};

export const payloads = new Map<string, AttachmentPayload>();

export function revokeObjectUrl(url: string | undefined): void {
  if (!url) {
    return;
  }
  URL.revokeObjectURL(url);
}

export function releaseVideoPoster(payload: AttachmentPayload): void {
  payload.videoPoster?.controller.abort();
  revokeObjectUrl(payload.videoPoster?.url);
}

export function releaseChatAttachmentPayload(id: string): void {
  const payload = payloads.get(id);
  if (!payload) {
    return;
  }
  releaseVideoPoster(payload);
  revokeObjectUrl(payload.previewUrl);
  payloads.delete(id);
}

export function releaseChatAttachmentPayloads(attachments: readonly ChatAttachment[] = []): void {
  for (const attachment of attachments) {
    releaseChatAttachmentPayload(attachment.id);
  }
}
