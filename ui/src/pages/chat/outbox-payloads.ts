import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  outboxPayloadTab,
  writeOutboxPayload,
  removeOutboxPayloads,
  type OutboxPayloadFailure,
} from "../../lib/chat/outbox-payload-store.runtime.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storageTargetForGateway, type ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { captureDurableChatAttachments } from "./durable-composer-persistence.ts";
import type { PayloadResult } from "./outbox-payloads.runtime.ts";

type Host = ChatComposerScope & { sessionKey?: string };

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
    sendState:
      item.sendState === "held" || awaitingDelivery ? ("held" as const) : ("failed" as const),
    sendError: outboxPayloadError(reason),
  };
}

function payloadScope(host: Host, item?: ChatQueueItem) {
  return resolveStoredUiConversationIdentity(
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
  const scope = payloadScope(host, item);
  if (isIncognitoComposerScope(host, scope)) {
    return item.attachmentPayload
      ? { status: "failed", reason: "unavailable" }
      : { status: "ready", update: {} };
  }
  const recoveryScope = readOfflineStorageScope(host);
  if (!recoveryScope) {
    return { status: "failed", reason: "unavailable" };
  }
  const isCurrent = captureOutboxPayloadOwner(host, scope);
  const gatewayOwner = storageTargetForGateway(host.settings?.gatewayUrl).gatewayOwner;
  const reference = item.attachmentPayload;
  let tabId: string;
  try {
    if (!isCurrent()) {
      return { status: "failed", reason: "unavailable" };
    }
    tabId = await outboxPayloadTab();
  } catch {
    return { status: "failed", reason: "unavailable" };
  }
  if (!isCurrent()) {
    return { status: "failed", reason: "unavailable" };
  }
  const owner = { tabId, gatewayOwner, recoveryScope, queueId: item.id };
  if (reference) {
    try {
      // Recovery needs its codec; first writes stay resident so offline queueing remains available.
      const { prepareRecoveredPayload } = await import("./outbox-payloads.runtime.ts");
      // Return without awaiting so preparation failures stay outside the import catch.
      return prepareRecoveredPayload(item, purpose, { owner, isCurrent, reference });
    } catch {
      return { status: "failed", reason: "unavailable" };
    }
  }
  if (purpose === "handoff" || item.attachmentStorageError === "missing") {
    return { status: "failed", reason: "missing" };
  }
  const attachments = captureDurableChatAttachments(item.attachments ?? []);
  if (!attachments) {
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
    item.attachments?.map(({ mimeType, fileName, sizeBytes, origin }) => [
      mimeType,
      fileName,
      sizeBytes,
      origin,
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
  const reference = item.attachmentPayload;
  if (reference) {
    void removeOutboxPayloads([reference]).catch(() => {});
  }
}
