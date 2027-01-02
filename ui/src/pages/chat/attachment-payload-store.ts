import { base64ToBytes } from "../../lib/bytes-base64.ts";
import { usesTemporaryWebKitStorage } from "../../lib/chat/attachment-storage.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import {
  payloads,
  releaseChatAttachmentPayload,
  releaseChatAttachmentPayloads,
  releaseVideoPoster,
  revokeObjectUrl,
  type AttachmentPayload,
} from "./attachment-payload-lifecycle.ts";

export {
  releaseChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-lifecycle.ts";

function createObjectUrl(blob: Blob): string | undefined {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return undefined;
  }
  return URL.createObjectURL(blob);
}

export function registerChatAttachmentPayload(params: {
  attachment: ChatAttachment;
  dataUrl: string;
  file: File;
}): ChatAttachment {
  releaseChatAttachmentPayload(params.attachment.id);
  const isImage = params.file.type.startsWith("image/");
  const bytes =
    isImage || usesTemporaryWebKitStorage() ? attachmentBytes(params.dataUrl) : undefined;
  payloads.set(params.attachment.id, {
    // A selected File can still reference a temporary screenshot on disk after
    // FileReader succeeds. Persist the bytes already read, not that live handle.
    blob: isImage ? (bytes ? blobFromBytes(bytes, params.dataUrl) : undefined) : params.file,
    bytes: usesTemporaryWebKitStorage() ? bytes : undefined,
    dataUrl: params.dataUrl,
  });
  return params.attachment;
}

export function getChatAttachmentDataUrl(attachment: ChatAttachment): string | null {
  return attachment.dataUrl ?? payloads.get(attachment.id)?.dataUrl ?? null;
}

export function getChatAttachmentVideoPosterUrl(
  attachment: ChatAttachment,
): Promise<string | null> | null {
  const payload = payloads.get(attachment.id);
  if (payload?.videoPoster) {
    return payload.videoPoster.promise;
  }
  if (!(payload?.blob instanceof File) || payload.blob.size > 512 * 1024 * 1024) {
    return null;
  }
  const file = payload.blob;
  const src = createObjectUrl(file);
  if (!src) {
    return null;
  }
  const controller = new AbortController();
  const poster: NonNullable<AttachmentPayload["videoPoster"]> = {
    controller,
    promise: import("../../lib/media/video-poster.ts")
      .then(
        ({ requestVideoPoster }) =>
          requestVideoPoster({
            key: file,
            src,
            width: 54,
            height: 54,
            signal: controller.signal,
          }),
        () => null,
      )
      .then((blob) => {
        if (!blob || payloads.get(attachment.id)?.videoPoster !== poster) {
          return null;
        }
        poster.url = createObjectUrl(blob);
        return poster.url ?? null;
      })
      .finally(() => revokeObjectUrl(src)),
  };
  payload.videoPoster = poster;
  return poster.promise;
}

function attachmentBytes(dataUrl: string): ArrayBuffer | undefined {
  const match = /^data:([^,]*),(.*)$/s.exec(dataUrl);
  if (!match) {
    return undefined;
  }
  const [, metadata = "", payload = ""] = match;
  try {
    return metadata.toLowerCase().includes(";base64")
      ? base64ToBytes(payload.replace(/\s+/gu, "")).buffer
      : new TextEncoder().encode(decodeURIComponent(payload.replace(/\+/gu, "%20"))).buffer;
  } catch {
    return undefined;
  }
}

function blobFromBytes(bytes: ArrayBuffer, dataUrl: string): Blob {
  return new Blob([bytes], { type: dataUrl.slice(5, dataUrl.indexOf(",")).split(";", 1)[0] });
}

export function getChatAttachmentStorageData(
  attachment: ChatAttachment,
): Blob | ArrayBuffer | null {
  const blob = getChatAttachmentBlob(attachment);
  return usesTemporaryWebKitStorage() ? (payloads.get(attachment.id)?.bytes ?? null) : blob;
}

export function getChatAttachmentBlob(attachment: ChatAttachment): Blob | null {
  const stored = payloads.get(attachment.id);
  if (stored?.blob) {
    return stored.blob;
  }
  const dataUrl = getChatAttachmentDataUrl(attachment);
  if (!dataUrl) {
    return null;
  }
  const bytes = attachmentBytes(dataUrl);
  if (!bytes) {
    return null;
  }
  const blob = blobFromBytes(bytes, dataUrl);
  payloads.set(attachment.id, {
    ...stored,
    blob,
    dataUrl,
    bytes: usesTemporaryWebKitStorage() ? bytes : undefined,
  });
  return blob;
}

export function getChatAttachmentPreviewUrl(attachment: ChatAttachment): string | null {
  const preview = attachment.previewUrl ?? payloads.get(attachment.id)?.previewUrl;
  if (preview) {
    return preview;
  }
  const blob = getChatAttachmentBlob(attachment);
  const objectUrl = blob && createObjectUrl(blob);
  if (objectUrl) {
    payloads.set(attachment.id, { ...payloads.get(attachment.id), previewUrl: objectUrl });
  }
  return objectUrl ?? getChatAttachmentDataUrl(attachment);
}

export function cloneChatAttachmentsForIndependentOwner(
  attachments: readonly ChatAttachment[],
): ChatAttachment[] {
  return attachments.map((attachment) => {
    const { id: _id, previewUrl: _previewUrl, ...metadata } = attachment;
    const dataUrl = getChatAttachmentDataUrl(attachment);
    return {
      ...metadata,
      id: generateAttachmentId(),
      imageSize: payloads.get(attachment.id)?.imageSize ?? attachment.imageSize,
      ...(dataUrl ? { dataUrl } : {}),
    };
  });
}

export function releaseDisplacedChatAttachmentPayloads(
  displaced: readonly ChatAttachment[],
  retained: ReadonlyArray<readonly ChatAttachment[]>,
): void {
  const retainedIds = new Set(retained.flat().map((attachment) => attachment.id));
  releaseChatAttachmentPayloads(displaced.filter((attachment) => !retainedIds.has(attachment.id)));
}

export function generateAttachmentId(): string {
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function discardChatAttachmentDataUrls(attachments: readonly ChatAttachment[] = []): void {
  for (const { id } of attachments) {
    const payload = payloads.get(id);
    if (!payload) {
      continue;
    }
    releaseVideoPoster(payload);
    if (payload.previewUrl) {
      payloads.set(id, { previewUrl: payload.previewUrl, imageSize: payload.imageSize });
    } else {
      payloads.delete(id);
    }
  }
}
