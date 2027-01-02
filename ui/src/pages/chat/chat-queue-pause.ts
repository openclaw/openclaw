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
import { updateStoredChatComposerQueueItems } from "./composer-queue-persistence.ts";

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

export function setChatQueuePaused(host: Host, paused: boolean, scope = paneScope(host)): boolean {
  const key = pauseKey(host, scope);
  const retained = new Set([
    ...chatOutboxOwner(host).retainedQueueIds(host, scope),
    ...(host.chatQueue ?? []).map((item) => item.id),
  ]);
  const rows = new Set([...(parkedRows.get(key) ?? [])].filter((id) => retained.has(id)));
  // One folded bucket can contain several live destinations. Pause/resume changes only this pane's rows.
  const changed: string[] = [];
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
    changed.push(item.id);
  }
  if (rows.size) {
    parkedRows.set(key, rows);
  } else {
    parkedRows.delete(key);
  }
  let allSaved = true;
  for (const id of changed) {
    const outbox = chatOutboxOwner(host).durable(host, id);
    const stored = outbox?.queue.find((item) => item.id === id);
    const next = rows.has(id) ? true : undefined;
    if (outbox && stored && stored.paused !== next) {
      const outcome = updateStoredChatComposerQueueItems(
        host,
        outbox.sessionKey,
        [{ expected: stored, next: { ...stored, paused: next } }],
        outbox.agentId,
      );
      allSaved &&= outcome === "committed";
    }
  }
  chatOutboxOwner(host).publish();
  return allSaved;
}

export function isChatQueueItemPaused(
  host: Host,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
): boolean {
  return item.paused === true || parkedChatQueueRows(host, scope)?.has(item.id) === true;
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
  return queue.find(
    (entry) =>
      (fresh?.has(entry.id) ||
        (!isChatQueueItemPaused(host, scope, entry) &&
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
