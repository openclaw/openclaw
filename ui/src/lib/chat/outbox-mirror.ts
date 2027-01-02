import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { savedOutboxPrefix } from "../../app/plugin-recovery-storage.ts";
import { getSafeLocalStorage, getSafeSessionStorage } from "../../local-storage.ts";
import { outboxPayloadTab } from "./outbox-payload-store.runtime.ts";
import type { StoredComposerState } from "./outbox-store-codec.ts";
import type { ComposerStorageTarget } from "./outbox-store-scope.ts";
import { recordingTarget } from "./recording-target.ts";

export function listOutboxMirrors(
  storage: Storage,
  target: ComposerStorageTarget,
): Array<{ key: string; tabId: string }> {
  const prefix = savedOutboxPrefix(target.gatewayOwner, target.recoveryScope);
  const suffix = `:${target.key}`;
  return Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "")
    .filter((key) => key.startsWith(prefix) && key.endsWith(suffix))
    .map((key) => ({ key, tabId: key.slice(prefix.length, -suffix.length) }));
}

function sendableOutboxes(targetKey: string): string {
  const stored = getSafeSessionStorage()?.getItem(targetKey);
  // SAFETY: writeStoredOutboxStore serialized this tab's row under the current storage version.
  const sessions = stored ? (JSON.parse(stored) as StoredComposerState).sessions : {};
  const copied = Object.entries(sessions).flatMap(
    ([key, { awaitingDefaults, queue, updatedAt }]) => {
      const sendable = isIncognitoSessionKey(key.slice(0, key.lastIndexOf("\u0000agent:")))
        ? undefined
        : queue?.filter((item) => !recordingTarget(item.attachments));
      return sendable?.length ? [[key, { awaitingDefaults, queue: sendable, updatedAt }]] : [];
    },
  );
  return copied.length ? JSON.stringify(Object.fromEntries(copied)) : "";
}

export async function mirrorOutboxes(target: ComposerStorageTarget): Promise<boolean> {
  const storage = getSafeLocalStorage();
  if (!storage || !globalThis.navigator?.locks) {
    return false;
  }
  try {
    if (!sendableOutboxes(target.key) && !listOutboxMirrors(storage, target).length) {
      return true;
    }
    const prefix = savedOutboxPrefix(target.gatewayOwner, target.recoveryScope);
    const key = `${prefix}${await outboxPayloadTab()}:${target.key}`;
    const payload = sendableOutboxes(target.key);
    if ((storage.getItem(key) ?? "") !== payload) {
      storage.removeItem(key);
      if (payload) {
        storage.setItem(key, payload);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function retireMirroredSession(
  target: ComposerStorageTarget,
  sessionKey: string,
  before: number,
): void {
  const storage = getSafeLocalStorage();
  for (const { key } of storage ? listOutboxMirrors(storage, target) : []) {
    const rows: unknown = JSON.parse(storage?.getItem(key) ?? "{}");
    if (!isRecord(rows)) {
      continue;
    }
    const retired = rows[sessionKey];
    if (isRecord(retired) && Number(retired.updatedAt) < before) {
      storage?.setItem(key, JSON.stringify({ ...rows, [sessionKey]: undefined }));
    }
  }
}
