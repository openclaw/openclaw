import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { generateUUID } from "../uuid.ts";
import {
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { mirrorOutboxes } from "./outbox-mirror.ts";
import {
  OUTBOX_PAYLOAD_STORE,
  removeOutboxPayloads,
  type PayloadReference,
} from "./outbox-payload-store.runtime.ts";
import { normalizeStoredSession } from "./outbox-store-codec.ts";
import type { ComposerStorageTarget } from "./outbox-store-scope.ts";
import {
  notifyStoredChatOutboxChanges,
  parseStoredChatOutboxScope,
  readStoredOutboxStore,
  writeStoredOutboxStore,
} from "./outbox-store.ts";

type PayloadMove = { from: PayloadReference; to: PayloadReference };

async function moveOutboxPayloads(moves: readonly PayloadMove[]): Promise<void> {
  if (!moves.length) {
    return;
  }
  const database = await openControlUiDatabase();
  const transaction = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite", {
    durability: "strict",
  });
  const store = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
  await Promise.all([
    transactionComplete(transaction),
    ...moves.map(async ({ from, to }) => {
      const row: unknown = await requestResult(store.get(from.key));
      if (isRecord(row) && isRecord(row.owner) && row.owner.tabId === from.tabId) {
        store.delete(from.key);
        store.put({ ...row, key: to.key, owner: { ...row.owner, tabId: to.tabId } });
      }
    }),
  ]);
}

export async function adoptMirror(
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
  const rows: unknown = JSON.parse(raw);
  const closed = Object.entries(isRecord(rows) ? rows : {}).flatMap(([key, value]) => {
    const row = normalizeStoredSession(value, parseStoredChatOutboxScope(key) ?? undefined);
    return row?.queue ? [{ key, row, queue: row.queue }] : [];
  });
  const moves = new Map<string, PayloadMove>();
  for (const { attachmentPayload: from } of closed.flatMap(({ queue }) => queue)) {
    if (from?.tabId === mirror.tabId) {
      moves.set(from.key, { from, to: { ...from, key: generateUUID(), tabId } });
    }
  }
  await moveOutboxPayloads([...moves.values()]);
  const unused = new Map(moves);
  try {
    if (local.getItem(mirror.key) !== raw) {
      throw new Error("Closed tab outbox changed");
    }
    const store = readStoredOutboxStore(session, target);
    for (const { key, row, queue } of closed) {
      const current = store.sessions[key];
      const known = new Set(current?.queue?.map((item) => item.id));
      const merged = [...(current?.queue ?? []), ...queue.filter((item) => !known.has(item.id))];
      store.sessions[key] = {
        ...(current ?? row),
        queue: merged.map((item) => {
          const move = item.attachmentPayload && moves.get(item.attachmentPayload.key);
          if (!move) {
            return item;
          }
          unused.delete(move.from.key);
          return Object.assign({}, item, { attachmentPayload: move.to });
        }),
      };
    }
    writeStoredOutboxStore(session, target, store);
  } catch (error) {
    await moveOutboxPayloads([...moves.values()].map(({ from, to }) => ({ from: to, to: from })));
    throw error;
  }
  notifyStoredChatOutboxChanges();
  const saved = await mirrorOutboxes(target);
  local.removeItem(mirror.key);
  if (!saved) {
    await mirrorOutboxes(target);
  }
  await removeOutboxPayloads([...unused.values()].map(({ to }) => to));
}
