import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { readOutboxPayload } from "../../lib/chat/outbox-payload-read.runtime.ts";
import {
  type PayloadOwner,
  type PayloadReference,
  removeOutboxPayloads,
  writeOutboxPayload,
  type OutboxPayloadFailure,
} from "../../lib/chat/outbox-payload-store.runtime.ts";

type PayloadUpdate = Pick<ChatQueueItem, "attachments" | "attachmentPayload" | "savedRecording"> & {
  attachmentStorageError?: undefined;
};
export type PayloadResult =
  | { status: "ready"; update: PayloadUpdate }
  | { status: "failed"; reason: OutboxPayloadFailure };

export async function prepareRecoveredPayload(
  item: ChatQueueItem,
  purpose: "send" | "handoff",
  {
    owner,
    isCurrent,
    reference,
  }: {
    owner: PayloadOwner;
    isCurrent: () => boolean;
    reference: PayloadReference;
  },
): Promise<PayloadResult> {
  if (!isCurrent()) {
    return { status: "failed", reason: "unavailable" };
  }
  const result = await readOutboxPayload(owner, reference);
  if (result.status === "failed") {
    return result;
  }
  const metadata = item.attachments ?? [];
  if (
    result.value.length !== metadata.length ||
    result.value.some((attachment, index) => {
      const expected = metadata[index]!;
      return (
        attachment.mimeType !== expected.mimeType ||
        attachment.fileName !== expected.fileName ||
        attachment.origin !== expected.origin ||
        attachment.recordedAudio !== expected.recordedAudio ||
        attachment.recordingRevision !== expected.recordingRevision ||
        attachment.sizeBytes !== expected.sizeBytes
      );
    })
  ) {
    return { status: "failed", reason: "missing" };
  }
  if (!isCurrent()) {
    return { status: "failed", reason: "unavailable" };
  }
  try {
    const attachments = await Promise.all(
      result.value.map(async (attachment, index) => ({
        ...metadata[index]!,
        ...(attachment.selectionAnnotation
          ? { selectionAnnotation: attachment.selectionAnnotation }
          : {}),
        dataUrl: await readBlobAsDataUrl(attachment.blob),
      })),
    );
    if (!isCurrent()) {
      return { status: "failed", reason: "unavailable" };
    }
    const update = {
      attachments,
      attachmentPayload: reference,
      attachmentStorageError: undefined,
    };
    if (purpose === "send" && reference.tabId !== owner.tabId) {
      const copy = await writeOutboxPayload(owner, result.value, item);
      if (copy.status === "failed") {
        return copy;
      }
      if (!isCurrent()) {
        await removeOutboxPayloads([copy.value]);
        return { status: "failed", reason: "unavailable" };
      }
      return {
        status: "ready",
        update: {
          ...update,
          attachmentPayload: copy.value,
        },
      };
    }
    return { status: "ready", update };
  } catch {
    return { status: "failed", reason: "missing" };
  }
}
