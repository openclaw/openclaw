import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { attachmentBlob, isStoredAttachmentData } from "./attachment-storage.ts";
import type { DurableComposerDraftAttachment } from "./chat-types.ts";
import {
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import {
  OUTBOX_PAYLOAD_STORE,
  outboxPayloadStorageFailure,
  type PayloadOwner,
  type PayloadReference,
  type PayloadResult,
} from "./outbox-payload-store.runtime.ts";
import { readChatSelectionAnnotation } from "./selection-annotation.ts";

export async function readOutboxPayload(
  owner: PayloadOwner,
  reference: PayloadReference,
): Promise<PayloadResult<DurableComposerDraftAttachment[]>> {
  if (reference.recoveryScope !== owner.recoveryScope) {
    return { status: "failed", reason: "missing" };
  }
  try {
    const database = await openControlUiDatabase();
    const transaction = database.transaction(OUTBOX_PAYLOAD_STORE);
    const completed = transactionComplete(transaction);
    const [value]: [unknown, void] = await Promise.all([
      requestResult(transaction.objectStore(OUTBOX_PAYLOAD_STORE).get(reference.key)),
      completed,
    ]);
    if (
      !isRecord(value) ||
      !isRecord(value.owner) ||
      value.key !== reference.key ||
      value.owner.gatewayOwner !== owner.gatewayOwner ||
      value.owner.recoveryScope !== owner.recoveryScope ||
      value.owner.queueId !== owner.queueId ||
      value.owner.tabId !== reference.tabId ||
      !Array.isArray(value.attachments) ||
      !value.attachments.length
    ) {
      return { status: "failed", reason: "missing" };
    }
    const attachments: DurableComposerDraftAttachment[] = [];
    for (const entry of value.attachments) {
      if (
        !isRecord(entry) ||
        !isStoredAttachmentData(entry.blob) ||
        typeof entry.mimeType !== "string" ||
        (entry.origin !== undefined && entry.origin !== "paste" && entry.origin !== "file") ||
        (entry.fileName !== undefined && typeof entry.fileName !== "string")
      ) {
        return { status: "failed", reason: "missing" };
      }
      const blob = attachmentBlob(entry.blob, entry.mimeType);
      if (entry.sizeBytes !== undefined && entry.sizeBytes !== blob.size) {
        return { status: "failed", reason: "missing" };
      }
      const selectionAnnotation = readChatSelectionAnnotation(entry.selectionAnnotation);
      attachments.push({
        blob,
        mimeType: entry.mimeType,
        ...(entry.origin ? { origin: entry.origin } : {}),
        ...(entry.recordedAudio === true ? { recordedAudio: true } : {}),
        ...(typeof entry.recordingRevision === "string"
          ? { recordingRevision: entry.recordingRevision }
          : {}),
        ...(selectionAnnotation ? { selectionAnnotation } : {}),
        ...(typeof entry.fileName === "string" ? { fileName: entry.fileName } : {}),
        ...(typeof entry.sizeBytes === "number" ? { sizeBytes: entry.sizeBytes } : {}),
      });
    }
    if (
      value.bytes !== attachments.reduce((total, attachment) => total + attachment.blob.size, 0)
    ) {
      return { status: "failed", reason: "missing" };
    }
    return { status: "ready", value: attachments };
  } catch (error) {
    return outboxPayloadStorageFailure(error);
  }
}
