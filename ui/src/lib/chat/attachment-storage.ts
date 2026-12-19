import type { DurableComposerDraftAttachment } from "./chat-types.ts";

export const MAX_DURABLE_DRAFT_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export type StoredAttachment = Omit<DurableComposerDraftAttachment, "blob"> & {
  blob: ArrayBuffer | Blob;
};

export function isStoredAttachmentData(value: unknown): value is ArrayBuffer | Blob {
  return value instanceof Blob || Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

export function usesTemporaryWebKitStorage(): boolean {
  return (
    typeof window !== "undefined" &&
    Reflect.get(window, "__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__") === true
  );
}

export function attachmentSize({ blob }: StoredAttachment): number {
  return blob instanceof Blob ? blob.size : blob.byteLength;
}

export function attachmentBlob(blob: ArrayBuffer | Blob, mimeType: string): Blob {
  return blob instanceof Blob ? blob : new Blob([blob], { type: mimeType });
}
