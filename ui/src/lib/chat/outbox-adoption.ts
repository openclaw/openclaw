import { getSafeLocalStorage, getSafeSessionStorage } from "../../local-storage.ts";
import { listOutboxMirrors, outboxMirrorSaved } from "./outbox-mirror.ts";
import {
  outboxPayloadTab,
  outboxTabLockName,
  removeOutboxPayloads,
  transferOutboxPayloads,
} from "./outbox-payload-store.runtime.ts";
import {
  MAX_RETAINED_QUEUE_ITEMS,
  MAX_STORED_SESSIONS,
  normalizeStoredSession,
} from "./outbox-store-codec.ts";
import type { ComposerStorageTarget } from "./outbox-store-scope.ts";
import {
  notifyStoredChatOutboxChanges,
  parseStoredChatOutboxScope,
  readStoredOutboxStore,
  storageTargetForComposer,
  writeStoredOutboxStore,
  type ChatComposerScope,
} from "./outbox-store.ts";

const adoptions = new Map<string, Promise<void>>();

async function adoptMirror(
  local: Storage,
  session: Storage,
  target: ComposerStorageTarget,
  mirror: { key: string; tabId: string },
  tabId: string,
): Promise<void> {
  const raw = local.getItem(mirror.key);
  if (!raw) {
    return;
  }
  const closed = Object.entries(JSON.parse(raw) as Record<string, unknown>).flatMap(
    ([key, value]) => {
      const row = normalizeStoredSession(value, parseStoredChatOutboxScope(key) ?? undefined);
      return row?.queue ? [{ key, row, queue: row.queue }] : [];
    },
  );
  const payloads = new Map(
    closed.flatMap(({ queue }) =>
      queue.flatMap(({ attachmentPayload }) =>
        attachmentPayload?.tabId === mirror.tabId
          ? [[attachmentPayload.key, { ...attachmentPayload, tabId }] as const]
          : [],
      ),
    ),
  );
  const merge = () => {
    const store = readStoredOutboxStore(session, target);
    const unused = new Map(payloads);
    for (const { key, row, queue } of closed) {
      const current = store.sessions[key];
      const known = new Set(current?.queue?.map((item) => item.id));
      const merged = [...(current?.queue ?? []), ...queue.filter((item) => !known.has(item.id))];
      store.sessions[key] = {
        ...(current ?? row),
        queue: merged.map((item) => {
          const payload = item.attachmentPayload && payloads.get(item.attachmentPayload.key);
          if (!payload) {
            return item;
          }
          unused.delete(payload.key);
          return Object.assign({}, item, { attachmentPayload: payload });
        }),
      };
    }
    return { store, unused };
  };
  const queues = Object.values(merge().store.sessions).filter((row) => row.queue?.length);
  if (
    queues.length > MAX_STORED_SESSIONS ||
    queues.some((row) => (row.queue?.length ?? 0) > MAX_RETAINED_QUEUE_ITEMS)
  ) {
    return;
  }
  await transferOutboxPayloads([...payloads.keys()], mirror.tabId, tabId);
  if (local.getItem(mirror.key) !== raw) {
    await transferOutboxPayloads([...payloads.keys()], tabId, mirror.tabId);
    return;
  }
  const { store, unused } = merge();
  try {
    writeStoredOutboxStore(session, target, store);
  } catch (error) {
    await transferOutboxPayloads([...payloads.keys()], tabId, mirror.tabId);
    throw error;
  }
  notifyStoredChatOutboxChanges();
  const saved = await outboxMirrorSaved(target.key);
  local.removeItem(mirror.key);
  if (!saved) {
    writeStoredOutboxStore(session, target, readStoredOutboxStore(session, target));
  }
  await removeOutboxPayloads([...unused.values()]);
}

export function adoptClosedTabOutboxes(state: ChatComposerScope): Promise<void> | undefined {
  const local = getSafeLocalStorage();
  const session = getSafeSessionStorage();
  const locks = globalThis.navigator?.locks;
  if (!local || !session || !locks) {
    return undefined;
  }
  const target = storageTargetForComposer(state);
  if (target.unavailable || !listOutboxMirrors(local, target.key).length) {
    return undefined;
  }
  const pending = adoptions.get(target.key);
  if (pending) {
    return pending;
  }
  const adoption = (async () => {
    const tabId = await outboxPayloadTab();
    for (const mirror of listOutboxMirrors(local, target.key)) {
      if (mirror.tabId !== tabId) {
        await locks
          .request(outboxTabLockName(mirror.tabId), { ifAvailable: true }, (lock) =>
            lock ? adoptMirror(local, session, target, mirror, tabId) : undefined,
          )
          .catch(() => {});
      }
    }
  })()
    .catch(() => {})
    .finally(() => adoptions.delete(target.key));
  adoptions.set(target.key, adoption);
  return adoption;
}
