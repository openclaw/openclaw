import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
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
  return resolveStoredUiConversationIdentity(host, host.sessionKey);
}

export function setChatQueuePaused(host: Host, paused: boolean, scope = paneScope(host)): void {
  const key = pauseKey(host, scope);
  const retained = new Set([
    ...chatOutboxOwner(host).retainedQueueIds(host, scope),
    ...(host.chatQueue ?? []).map((item) => item.id),
  ]);
  const rows = new Set([...(parkedRows.get(key) ?? [])].filter((id) => retained.has(id)));
  // One folded bucket can contain several live destinations. Pause/resume changes only this pane's rows.
  for (const item of host.chatQueue ?? []) {
    if (!retained.has(item.id) || !chatOutboxItemMatchesPane(host, scope, item)) {
      continue;
    }
    rows.delete(item.id);
    const unconfirmedFollowUp =
      item.sendState === "waiting-reconnect" &&
      (item.queueMode === "followup" || item.queueMode === "collect");
    if (paused && (!item.sendAttempts || unconfirmedFollowUp) && !IN_FLIGHT.has(item.sendState)) {
      rows.add(item.id);
    }
  }
  if (rows.size) {
    parkedRows.set(key, rows);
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

export function chatOutboxRequiresIdle(item: ChatQueueItem): boolean {
  return !item.sendAttempts && item.sendRequestStartedAtMs === undefined && !item.queueMode;
}

export function chatOutboxHead(
  host: Host,
  queue: readonly ChatQueueItem[],
  eligible: (entry: ChatQueueItem) => boolean,
  scope = paneScope(host),
  fresh?: ReadonlySet<string>,
) {
  const parked = parkedChatQueueRows(host, scope);
  return queue.find(
    (entry) =>
      (fresh?.has(entry.id) ||
        (!parked?.has(entry.id) &&
          (entry.sendState !== "failed" || entry.localCommandName || entry.offlineTarget))) &&
      eligible(entry),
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
