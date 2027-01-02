import { getSafeLocalStorage, getSafeSessionStorage } from "../../local-storage.ts";
import { listOutboxMirrors } from "./outbox-mirror.ts";
import { outboxPayloadTab } from "./outbox-payload-store.runtime.ts";
import { storageTargetForComposer, type ChatComposerScope } from "./outbox-store.ts";

const adoptions = new Map<string, Promise<void>>();

export function adoptClosedTabOutboxes(state: ChatComposerScope): Promise<void> | undefined {
  const local = getSafeLocalStorage();
  const session = getSafeSessionStorage();
  const locks = globalThis.navigator?.locks;
  if (!local || !session || !locks) {
    return undefined;
  }
  const target = storageTargetForComposer(state);
  if (target.unavailable || !listOutboxMirrors(local, target).length) {
    return undefined;
  }
  const pending = adoptions.get(target.key);
  if (pending) {
    return pending;
  }
  const adoption = (async () => {
    const tabId = await outboxPayloadTab();
    const mirrors = listOutboxMirrors(local, target).filter((mirror) => mirror.tabId !== tabId);
    if (!mirrors.length) {
      return;
    }
    const { adoptMirror } = await import("./outbox-adoption.runtime.ts");
    for (const mirror of mirrors) {
      await locks
        .request(`openclaw-outbox:${mirror.tabId}`, { ifAvailable: true }, (lock) =>
          lock ? adoptMirror(local, session, target, mirror, tabId) : undefined,
        )
        .catch(() => {});
    }
  })()
    .catch(() => {})
    .finally(() => adoptions.delete(target.key));
  adoptions.set(target.key, adoption);
  return adoption;
}
