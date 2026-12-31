import { clearStoredChatSnapshots } from "../pages/chat/session-snapshot-invalidation.ts";
import { clearBootRecords, retirePendingBootRecord, type BootRecordOwner } from "./boot-record.ts";

function snapshotPrefix(gatewayScope: string, recoveryScope: string) {
  return `scope:${JSON.stringify([gatewayScope, recoveryScope])}\u0000`;
}

export function clearWarmBootState(gatewayScope: string, owner: BootRecordOwner): Promise<void> {
  clearBootRecords(gatewayScope, owner);
  const recoveryScope = owner.recoveryScope;
  if (!recoveryScope) {
    return Promise.resolve();
  }
  return clearStoredChatSnapshots(snapshotPrefix(gatewayScope, recoveryScope));
}

export async function clearSavedOutboxes(
  gatewayScope: string,
  recoveryScope?: string,
): Promise<void> {
  const { clearOutboxMirrors } = await import("../lib/chat/outbox-mirror.ts");
  clearOutboxMirrors(gatewayScope, recoveryScope);
}

export function evictWarmBootSnapshots(gatewayScope: string, recoveryScope: string): Promise<void> {
  retirePendingBootRecord(gatewayScope, { recoveryScope });
  return clearStoredChatSnapshots(snapshotPrefix(gatewayScope, recoveryScope), "cache-eviction");
}
