import { base64ToBytes } from "../../lib/bytes-base64.ts";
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

const draftPayloads = new WeakMap<ChatAttachment, { id: string; blob?: Blob }>();

export function chatAttachmentDraftId(attachment: ChatAttachment): string {
  let payload = draftPayloads.get(attachment);
  if (!payload) {
    payload = { id: generateAttachmentId() };
    draftPayloads.set(attachment, payload);
  }
  return payload.id;
}

export function rememberChatAttachmentDraftPayload(
  attachment: ChatAttachment,
  id: string,
  blob?: Blob,
) {
  draftPayloads.set(attachment, { id, blob });
  return attachment;
}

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
  payloads.set(params.attachment.id, {
    blob: params.file,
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

function blobFromDataUrl(dataUrl: string): Blob | null {
  const match = /^data:([^,]*),(.*)$/s.exec(dataUrl);
  if (!match) {
    return null;
  }
  const metadata = match[1] ?? "";
  const payload = match[2] ?? "";
  try {
    const content = metadata.toLowerCase().includes(";base64")
      ? base64ToBytes(payload.replace(/\s+/gu, ""))
      : decodeURIComponent(payload.replace(/\+/gu, "%20"));
    return new Blob([content], { type: metadata.split(";", 1)[0] });
  } catch {
    return null;
  }
}

export function getChatAttachmentBlob(attachment: ChatAttachment): Blob | null {
  const stored = payloads.get(attachment.id);
  if (stored?.blob) {
    return stored.blob;
  }
  const checkpoint = draftPayloads.get(attachment)?.blob;
  if (checkpoint) {
    return checkpoint;
  }
  const dataUrl = getChatAttachmentDataUrl(attachment);
  if (!dataUrl) {
    return null;
  }
  const blob = blobFromDataUrl(dataUrl);
  if (blob) {
    payloads.set(attachment.id, { ...stored, blob, dataUrl });
  }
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

export function cloneChatAttachmentForIndependentOwner(attachment: ChatAttachment): ChatAttachment {
  const { id: _id, previewUrl: _previewUrl, ...metadata } = attachment;
  const dataUrl = getChatAttachmentDataUrl(attachment);
  return { ...metadata, id: generateAttachmentId(), ...(dataUrl ? { dataUrl } : {}) };
}

export function cloneChatAttachmentsForIndependentOwner(
  attachments: readonly ChatAttachment[],
): ChatAttachment[] {
  return attachments.map(cloneChatAttachmentForIndependentOwner);
}

function snapshotChatAttachment(attachment: ChatAttachment): ChatAttachment {
  const dataUrl = getChatAttachmentDataUrl(attachment);
  return { ...attachment, ...(dataUrl ? { dataUrl } : {}) };
}

export function snapshotChatAttachments(attachments: readonly ChatAttachment[]): ChatAttachment[] {
  return attachments.map(snapshotChatAttachment);
}

export function checkpointChatAttachments(
  attachments: readonly ChatAttachment[],
): ChatAttachment[] {
  return attachments.map((attachment) => {
    const snapshot = snapshotChatAttachment(attachment);
    const blob = getChatAttachmentBlob(attachment);
    const id = chatAttachmentDraftId(attachment);
    draftPayloads.set(snapshot, { id, ...(blob ? { blob } : {}) });
    return snapshot;
  });
}

export function restoreChatAttachmentCheckpoint(
  current: ChatAttachment[],
  original: readonly ChatAttachment[],
): ChatAttachment[] {
  const remaining = new Map(current.map((attachment) => [attachment.id, attachment]));
  const restored = original.map((attachment) => {
    const live = remaining.get(attachment.id);
    remaining.delete(attachment.id);
    if (live) {
      return live;
    }
    const { previewUrl: _previewUrl, ...snapshot } = attachment;
    const payload = draftPayloads.get(attachment);
    if (payload) {
      draftPayloads.set(snapshot, payload);
    }
    return snapshot;
  });
  return [...restored, ...remaining.values()];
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
      payloads.set(id, { previewUrl: payload.previewUrl });
    } else {
      payloads.delete(id);
    }
  }
}
