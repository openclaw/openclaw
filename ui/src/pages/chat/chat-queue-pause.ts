import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";

type Host = ChatComposerScope & { sessionKey: string; chatQueue?: readonly ChatQueueItem[] };

const parkedRows = new Map<string, Set<string>>();
const IN_FLIGHT = new Set<ChatQueueItem["sendState"]>([
  "submitting",
  "sending",
  "executing-command",
]);

function pauseKey(host: ChatComposerScope, scope: StoredChatOutboxScope): string {
  return `${outboxOwnerKey(host)}\u0000${storedChatOutboxScopeKey(scope)}`;
}

function paneScope(host: Host): StoredChatOutboxScope {
  return resolveUiConversationIdentity(host, host.sessionKey);
}

export function setChatQueuePaused(host: Host, paused: boolean, scope = paneScope(host)): void {
  const key = pauseKey(host, scope);
  const ids = paused
    ? (host.chatQueue ?? []).filter((item) => !item.sendAttempts && !IN_FLIGHT.has(item.sendState))
    : [];
  if (!ids.length && !parkedRows.has(key)) {
    return;
  }
  if (ids.length) {
    parkedRows.set(key, new Set(ids.map((item) => item.id)));
  } else {
    parkedRows.delete(key);
  }
  chatOutboxOwner(host).publish();
}

export function parkedChatQueueRows(
  host: Host,
  scope = paneScope(host),
): ReadonlySet<string> | undefined {
  return parkedRows.get(pauseKey(host, scope));
}

export function chatOutboxHead(
  host: Host,
  queue: readonly ChatQueueItem[],
  scope = paneScope(host),
  fresh?: ReadonlySet<string>,
) {
  const parked = parkedChatQueueRows(host, scope);
  return queue.find(
    (entry) =>
      fresh?.has(entry.id) ||
      (!parked?.has(entry.id) && (entry.sendState !== "failed" || entry.localCommandName)),
  );
}

export function resumeParkedChatQueueItem(
  host: Host,
  scope: StoredChatOutboxScope,
  id: string,
): void {
  const key = pauseKey(host, scope);
  const rows = parkedRows.get(key);
  if (!rows?.delete(id)) {
    return;
  }
  if (!rows.size) {
    parkedRows.delete(key);
  }
  chatOutboxOwner(host).publish();
}
