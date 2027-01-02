import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatQueueItem } from "./chat-types.ts";
import { requestResult, transactionComplete } from "./control-ui-database.runtime.ts";
import {
  OUTBOX_PAYLOAD_STORE,
  outboxPayloadTab,
  type findClosedRecordings,
} from "./outbox-payload-store.runtime.ts";
import { normalizeStoredQueueItem } from "./outbox-store-codec.ts";
import { recordingTarget } from "./recording-target.ts";

export type ClosedRecordings = NonNullable<Awaited<ReturnType<typeof findClosedRecordings>>>;
export async function recoverClosedRecordings(
  { database, keys, owner, scope }: ClosedRecordings,
  current: () => boolean,
  known: (id: string) => boolean,
  accepted: (runId: string) => boolean,
): Promise<ChatQueueItem[]> {
  const tabId = await outboxPayloadTab();
  const locks = await globalThis.navigator?.locks?.query?.();
  const active = new Set(locks?.held?.map((lock) => lock.name));
  const result = new Map<string, ChatQueueItem>();
  const transaction = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite");
  const store = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
  const completed = transactionComplete(transaction);
  for (const key of keys) {
    const value: unknown = await requestResult(store.get(key));
    if (!current()) {
      break;
    }
    if (
      typeof key !== "string" ||
      !isRecord(value) ||
      !isRecord(value.owner) ||
      !isRecord(value.recording) ||
      value.key !== key ||
      value.owner.gatewayOwner !== owner.gatewayOwner ||
      value.owner.recoveryScope !== owner.recoveryScope ||
      typeof value.owner.tabId !== "string" ||
      (value.owner.tabId !== tabId && active.has(`openclaw-outbox:${value.owner.tabId}`))
    ) {
      continue;
    }
    const attachmentPayload = { key, tabId, recoveryScope: owner.recoveryScope };
    const item = normalizeStoredQueueItem({ ...value.recording, attachmentPayload }, scope);
    const target = recordingTarget(item?.attachments);
    if (
      !item ||
      !target ||
      item.id !== value.owner.queueId ||
      item.sessionKey !== scope.sessionKey ||
      item.agentId !== scope.agentId ||
      !item.sendRunId ||
      known(item.id)
    ) {
      continue;
    }
    if (accepted(item.sendRunId)) {
      store.delete(key);
      continue;
    }
    const previous = result.get(item.sendRunId);
    if (previous?.attachmentPayload) {
      if (item.savedRecording !== "local" || previous.savedRecording === "local") {
        store.delete(key);
        continue;
      }
      store.delete(previous.attachmentPayload.key);
    }
    store.put({ ...value, owner: { ...value.owner, tabId } });
    result.set(item.sendRunId, item);
  }
  await completed;
  return [...result.values()];
}
