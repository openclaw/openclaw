import { getSafeSessionStorage } from "../../local-storage.ts";
import {
  readStoredOutboxStore,
  storageTargetForGateway,
  storageTargetForComposer,
  type ChatComposerScope,
  type StoredComposerRecovery,
} from "./outbox-store.ts";

export type ChatOutboxRecoveryEntry = StoredComposerRecovery & {
  id: string;
  owner: { gatewayOwner: string; recoveryScope?: string };
};

export function readOutboxRecoverySource(state: ChatComposerScope) {
  const storage = getSafeSessionStorage();
  if (!storage) {
    throw new Error("Browser storage is unavailable");
  }
  const target = storageTargetForComposer(state);
  const store = readStoredOutboxStore(storage, target);
  const legacy = target.recoveryScope
    ? readStoredOutboxStore(storage, storageTargetForGateway(state.settings?.gatewayUrl))
    : null;
  const blocked = store.recoveryBlocked === true || legacy?.recoveryBlocked === true;
  const hasLegacy =
    legacy && (Object.keys(legacy.sessions).length || Object.keys(legacy.recovery).length);
  return {
    blocked,
    storage,
    target,
    recovery: store.recovery,
    legacy: hasLegacy ? legacy : null,
  };
}
