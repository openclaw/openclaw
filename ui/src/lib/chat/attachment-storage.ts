import type { DurableComposerDraftAttachment } from "./chat-types.ts";

export type StoredAttachment = Omit<DurableComposerDraftAttachment, "blob"> & {
  blob: ArrayBuffer | Blob;
};

export function isStoredAttachmentData(value: unknown): value is ArrayBuffer | Blob {
  return value instanceof Blob || Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

export function encodeAttachments(attachments: DurableComposerDraftAttachment[]) {
  return Promise.all(
    attachments.map(async ({ blob, ...metadata }) => ({
      ...metadata,
      blob: await blob.arrayBuffer(),
    })),
  );
}

export function attachmentBlob(blob: ArrayBuffer | Blob, mimeType: string): Blob {
  return blob instanceof Blob ? blob : new Blob([blob], { type: mimeType });
}
