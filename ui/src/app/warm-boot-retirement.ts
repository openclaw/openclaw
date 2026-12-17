import { clearStoredChatSnapshots } from "../pages/chat/session-snapshot-invalidation.ts";
import { clearBootRecords, type BootRecordOwner } from "./boot-record.ts";

export function clearWarmBootState(gatewayScope: string, owner: BootRecordOwner): Promise<void> {
  clearBootRecords(gatewayScope, owner);
  const recoveryScope = owner.recoveryScope;
  if (!recoveryScope) {
    return Promise.resolve();
  }
  return clearStoredChatSnapshots(`scope:${JSON.stringify([gatewayScope, recoveryScope])}\u0000`);
}
