import { clearStoredChatSnapshots } from "../pages/chat/session-snapshot-invalidation.ts";
import { clearBootRecords, type BootRecordOwner } from "./boot-record.ts";

export function clearWarmBootState(gatewayScope: string, owner: BootRecordOwner): Promise<void> {
  clearBootRecords(gatewayScope, owner);
  return owner.recoveryScope
    ? clearWarmBootSnapshots(gatewayScope, owner.recoveryScope)
    : Promise.resolve();
}

export function clearWarmBootSnapshots(gatewayScope: string, recoveryScope: string): Promise<void> {
  return clearStoredChatSnapshots(`scope:${JSON.stringify([gatewayScope, recoveryScope])}\u0000`);
}
