import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { t } from "../../i18n/index.ts";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  outboxPayloadTab,
  readOutboxPayload,
  removeOutboxPayloads,
  writeOutboxPayload,
  type OutboxPayloadFailure,
} from "../../lib/chat/outbox-payload-store.runtime.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storageTargetForGateway, type ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { captureDurableChatAttachments } from "./durable-composer-persistence.ts";

type Host = ChatComposerScope & { sessionKey?: string };
type PayloadUpdate = Pick<ChatQueueItem, "attachments" | "attachmentPayload"> & {
  attachmentStorageError?: undefined;
};
type PayloadResult =
  | { status: "ready"; update: PayloadUpdate }
  | { status: "failed"; reason: OutboxPayloadFailure };

export function outboxPayloadError(reason: OutboxPayloadFailure): string {
  return t(
    `chat.sendErrors.outboxPayload${reason === "capacity" ? "Capacity" : reason === "missing" ? "Missing" : "Unavailable"}`,
  );
}

export function failOutboxPayload(item: ChatQueueItem, reason: OutboxPayloadFailure) {
  const awaitingDelivery =
    item.sendState !== "failed" &&
    ((item.sendAttempts ?? 0) > 0 || item.sendRequestStartedAtMs !== undefined);
  return {
    ...item,
    attachmentStorageError: reason,
    // Missing local bytes cannot settle an earlier transport attempt or release its FIFO slot.
    sendState:
      item.sendState === "held" || awaitingDelivery ? ("held" as const) : ("failed" as const),
    sendError: outboxPayloadError(reason),
  };
}

function payloadScope(host: Host, item?: ChatQueueItem) {
  return resolveUiConversationIdentity(
    host,
    item?.sessionKey ?? host.sessionKey ?? "",
    item?.agentId,
  );
}

export function captureOutboxPayloadOwner(
  host: Host,
  scope: StoredChatOutboxScope = payloadScope(host),
): () => boolean {
  const gateway = host.settings?.gatewayUrl;
  const recoveryScope = readOfflineStorageScope(host);
  const incognito = isIncognitoComposerScope(host, scope);
  return () =>
    host.settings?.gatewayUrl === gateway &&
    readOfflineStorageScope(host) === recoveryScope &&
    isIncognitoComposerScope(host, scope) === incognito;
}

async function preparePayload(
  host: Host,
  item: ChatQueueItem,
  purpose: "send" | "handoff",
): Promise<PayloadResult> {
  if (!item.attachments?.length && !item.attachmentPayload && !item.attachmentStorageError) {
    return { status: "ready", update: {} };
  }
  // Incognito keeps the existing tab-only inline outbox and its quota. It must
  // never acquire restart-persistent Blob ownership or hydrate a regular row.
  const scope = payloadScope(host, item);
  if (isIncognitoComposerScope(host, scope)) {
    return item.attachmentPayload
      ? { status: "failed", reason: "unavailable" }
      : { status: "ready", update: {} };
  }
  const metadata = item.attachments ?? [];
  const inline = metadata.filter((attachment) => !attachment.storedVideo);
  const recoveryScope = readOfflineStorageScope(host);
  if (!recoveryScope) {
    return { status: "failed", reason: "unavailable" };
  }
  const isCurrent = captureOutboxPayloadOwner(host, scope);
  if (!item.attachmentPayload && inline.length === 0) {
    return item.attachmentStorageError
      ? { status: "failed", reason: item.attachmentStorageError }
      : { status: "ready", update: {} };
  }
  let tabId: string;
  try {
    tabId = await outboxPayloadTab();
  } catch {
    return { status: "failed", reason: "unavailable" };
  }
  if (!isCurrent()) {
    return { status: "failed", reason: "unavailable" };
  }
  const owner = {
    tabId,
    gatewayOwner: storageTargetForGateway(host.settings?.gatewayUrl).gatewayOwner,
    recoveryScope,
    queueId: item.id,
  };
  if (item.attachmentPayload) {
    const result = await readOutboxPayload(owner, item.attachmentPayload);
    if (result.status === "failed") {
      return result;
    }
    if (
      result.value.length !== inline.length ||
      result.value.some((attachment, index) => {
        const expected = inline[index]!;
        return (
          attachment.mimeType !== expected.mimeType ||
          attachment.fileName !== expected.fileName ||
          attachment.origin !== expected.origin ||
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
      // Restore into isolated objects; no consumer sees a partially hydrated batch.
      let index = 0;
      const attachments = await Promise.all(
        metadata.map(async (expected) => {
          if (expected.storedVideo) {
            return expected;
          }
          const attachment = result.value[index++]!;
          return Object.assign({}, expected, {
            ...(attachment.selectionAnnotation
              ? { selectionAnnotation: attachment.selectionAnnotation }
              : {}),
            dataUrl: await readBlobAsDataUrl(attachment.blob),
          });
        }),
      );
      if (!isCurrent()) {
        return { status: "failed", reason: "unavailable" };
      }
      const update = {
        attachments,
        attachmentPayload: item.attachmentPayload,
        attachmentStorageError: undefined,
      };
      if (purpose === "send" && item.attachmentPayload.tabId !== tabId) {
        const copy = await writeOutboxPayload(owner, result.value);
        if (copy.status === "failed") {
          return copy;
        }
        if (!isCurrent()) {
          await removeOutboxPayloads([copy.value]);
          return { status: "failed", reason: "unavailable" };
        }
        // A duplicate tab keeps the original submission ID; server admission
        // deduplicates its retry while each tab owns its attachment bytes.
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
  // Delivery already happened: read existing bytes, never allocate a new bundle.
  if (purpose === "handoff" || item.attachmentStorageError === "missing") {
    return { status: "failed", reason: "missing" };
  }
  const attachments = captureDurableChatAttachments(inline);
  if (!attachments) {
    return { status: "failed", reason: "missing" };
  }
  if (!attachments.every((attachment) => attachment.blob !== undefined)) {
    return { status: "failed", reason: "missing" };
  }
  const result = await writeOutboxPayload(owner, attachments);
  if (result.status === "failed") {
    return result;
  }
  if (!isCurrent()) {
    await removeOutboxPayloads([result.value]);
    return { status: "failed", reason: "unavailable" };
  }
  return {
    status: "ready",
    update: { attachmentPayload: result.value, attachmentStorageError: undefined },
  };
}

// Preview and drain share reads/copies so a cloned tab cannot create competing refs.
// Check admission per caller; only equivalent bundle identities and metadata may join.
// Share attachment updates, never the first caller's delivery state or captured destination.
const pendingPayloads = new Map<string, Promise<PayloadResult>>();
export async function prepareOutboxPayload(
  host: Host,
  item: ChatQueueItem,
  purpose: "send" | "handoff" = "send",
): Promise<PayloadResult> {
  const reference = item.attachmentPayload;
  const scope = payloadScope(host, item);
  if (!reference || isIncognitoComposerScope(host, scope) || !readOfflineStorageScope(host)) {
    return preparePayload(host, item, purpose);
  }
  const key = JSON.stringify([
    item.id,
    reference.key,
    reference.tabId,
    reference.recoveryScope,
    scope,
    host.settings?.gatewayUrl,
    readOfflineStorageScope(host),
    purpose,
    item.attachments?.map(({ mimeType, fileName, sizeBytes, origin, storedVideo }) => [
      mimeType,
      fileName,
      sizeBytes,
      origin,
      storedVideo,
    ]),
  ]);
  const isCurrent = captureOutboxPayloadOwner(host, scope);
  let pending = pendingPayloads.get(key);
  if (!pending) {
    pending = preparePayload(host, item, purpose).finally(() => pendingPayloads.delete(key));
    pendingPayloads.set(key, pending);
  }
  const result = await pending;
  if (!isCurrent()) {
    return { status: "failed", reason: "unavailable" };
  }
  return result;
}

export function retireOutboxPayload(item: Pick<ChatQueueItem, "attachmentPayload">): void {
  if (item.attachmentPayload) {
    void removeOutboxPayloads([item.attachmentPayload]);
  }
}
