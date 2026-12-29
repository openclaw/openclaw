import { getSafeLocalStorage } from "../../local-storage.ts";
import { outboxPayloadTab } from "./outbox-payload-store.runtime.ts";
import type { StoredComposerSession } from "./outbox-store-codec.ts";

const MIRROR_KEY_PREFIX = "openclaw.control.chatOutbox.v1:";
const lastMirrored = new Map<string, string>();

export function listOutboxMirrors(
  storage: Storage,
  targetKey: string,
): Array<{ key: string; tabId: string }> {
  const suffix = `:${targetKey}`;
  return Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "")
    .filter((key) => key.startsWith(MIRROR_KEY_PREFIX) && key.endsWith(suffix))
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
  const payload = outboxes.length
    ? JSON.stringify(
        Object.fromEntries(
          outboxes.map(([key, { awaitingDefaults, queue, updatedAt }]) => [
            key,
            { awaitingDefaults, queue, updatedAt },
          ]),
        ),
      )
    : "";
  const previous =
    lastMirrored.get(targetKey) ?? (listOutboxMirrors(storage, targetKey).length ? undefined : "");
  if (payload === previous) {
    return;
  }
  lastMirrored.set(targetKey, payload);
  void outboxPayloadTab()
    .then((tabId) => {
      const key = `${MIRROR_KEY_PREFIX}${tabId}:${targetKey}`;
      storage.removeItem(key);
      if (payload) {
        storage.setItem(key, payload);
      }
    })
    .catch(() => {
      lastMirrored.delete(targetKey);
    });
}
