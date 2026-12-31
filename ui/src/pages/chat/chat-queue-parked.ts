import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";

const parkedRows = new Map<string, Set<string>>();

export function hasParkedChatQueueRows(ownerKey: string): boolean {
  return [...parkedRows.keys()].some((key) => key.startsWith(`${ownerKey}\u0000`));
}

function pauseKey(ownerKey: string, scope: StoredChatOutboxScope): string {
  return `${ownerKey}\u0000${storedChatOutboxScopeKey(scope)}`;
}

export function readParkedChatQueueRows(
  ownerKey: string,
  scope: StoredChatOutboxScope,
): ReadonlySet<string> | undefined {
  return parkedRows.get(pauseKey(ownerKey, scope));
}

export function replaceParkedChatQueueRows(
  ownerKey: string,
  scope: StoredChatOutboxScope,
  rows: Set<string>,
): void {
  const key = pauseKey(ownerKey, scope);
  if (rows.size) {
    parkedRows.set(key, rows);
  } else {
    parkedRows.delete(key);
  }
}

export function forgetParkedChatQueueItem(
  ownerKey: string,
  scope: StoredChatOutboxScope,
  id: string,
) {
  const key = pauseKey(ownerKey, scope);
  const rows = parkedRows.get(key);
  if (!rows?.delete(id)) {
    return false;
  }
  if (!rows.size) {
    parkedRows.delete(key);
  }
  return true;
}
