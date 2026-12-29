import { isNativeMobileHost, isNativeWebChromeHost } from "../../app/native-web-chrome.ts";
import type { DurableComposerDraftAttachment } from "./chat-types.ts";

export type StoredAttachment = Omit<DurableComposerDraftAttachment, "blob"> & {
  blob: ArrayBuffer | Blob;
};

export function isStoredAttachmentData(value: unknown): value is ArrayBuffer | Blob {
  return value instanceof Blob || Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

export function usesTemporaryWebKitStorage(): boolean {
  return (
    typeof window !== "undefined" &&
    (Reflect.get(window, "__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__") === true ||
      (isNativeMobileHost() && isNativeWebChromeHost()))
  );
}

export function attachmentSize({ blob }: Pick<StoredAttachment, "blob">): number {
  return blob instanceof Blob ? blob.size : blob.byteLength;
}

export function attachmentBlob(blob: ArrayBuffer | Blob, mimeType: string): Blob {
  return blob instanceof Blob ? blob : new Blob([blob], { type: mimeType });
}
