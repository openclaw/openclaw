import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { getSafeLocalStorage } from "../../local-storage.ts";
import { outboxPayloadTab } from "./outbox-payload-store.runtime.ts";
import type { StoredComposerSession } from "./outbox-store-codec.ts";
import { recordingTarget } from "./recording-target.ts";

const MIRROR_KEY_PREFIX = "openclaw.control.chatOutbox.v1:";
const mirrored = new Map<string, { payload: string; saved: Promise<boolean> }>();

const listMirrorKeys = (storage: Storage) =>
  Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "").filter((key) =>
    key.startsWith(MIRROR_KEY_PREFIX),
  );

export function listOutboxMirrors(
  storage: Storage,
  targetKey: string,
): Array<{ key: string; tabId: string }> {
  const suffix = `:${targetKey}`;
  return listMirrorKeys(storage)
    .filter((key) => key.endsWith(suffix))
    .map((key) => ({ key, tabId: key.slice(MIRROR_KEY_PREFIX.length, -suffix.length) }));
}

export function mirrorOutboxes(
  targetKey: string,
  outboxes: ReadonlyArray<[string, StoredComposerSession]>,
): void {
  const storage = getSafeLocalStorage();
  if (!storage || !globalThis.navigator?.locks) {
    return;
  }
  const copied = outboxes.flatMap(([key, { awaitingDefaults, queue, updatedAt }]) => {
    const sendable = queue?.filter((item) => !recordingTarget(item.attachments));
    return sendable?.length ? [[key, { awaitingDefaults, queue: sendable, updatedAt }]] : [];
  });
  const payload = copied.length ? JSON.stringify(Object.fromEntries(copied)) : "";
  const previous =
    mirrored.get(targetKey)?.payload ??
    (listOutboxMirrors(storage, targetKey).length ? undefined : "");
  if (payload === previous) {
    return;
  }
  const saved = outboxPayloadTab()
    .then((tabId) => {
      const key = `${MIRROR_KEY_PREFIX}${tabId}:${targetKey}`;
      storage.removeItem(key);
      if (payload) {
        storage.setItem(key, payload);
      }
      return true;
    })
    .catch(() => {
      mirrored.delete(targetKey);
      return false;
    });
  mirrored.set(targetKey, { payload, saved });
}

export async function outboxMirrorSaved(targetKey: string): Promise<boolean> {
  return (await mirrored.get(targetKey)?.saved) ?? false;
}

export function retireMirroredSession(targetKey: string, sessionKey: string, before: number): void {
  const storage = getSafeLocalStorage();
  for (const { key } of storage ? listOutboxMirrors(storage, targetKey) : []) {
    const { [sessionKey]: retired, ...kept } = JSON.parse(storage?.getItem(key) ?? "{}") as Record<
      string,
      StoredComposerSession
    >;
    if (retired && retired.updatedAt < before) {
      storage?.setItem(key, JSON.stringify(kept));
    }
  }
}

export function clearOutboxMirrors(gatewayScope: string, recoveryScope?: string): void {
  const storage = getSafeLocalStorage();
  for (const key of storage ? listMirrorKeys(storage) : []) {
    const [gatewayUrl = "", , account] = key.split(":").slice(3);
    if (
      gatewayCredentialScope(decodeURIComponent(gatewayUrl)) === gatewayScope &&
      (recoveryScope === undefined || account === encodeURIComponent(recoveryScope))
    ) {
      storage?.removeItem(key);
    }
  }
  mirrored.clear();
}
