import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  forgetParkedChatQueueItem,
  readParkedChatQueueRows,
  replaceParkedChatQueueRows,
} from "./chat-queue-parked.ts";

type Host = ChatComposerScope & { sessionKey: string; chatQueue?: readonly ChatQueueItem[] };

const IN_FLIGHT = new Set<ChatQueueItem["sendState"]>(["sending", "executing-command"]);

function paneScope(host: Host): StoredChatOutboxScope {
  return resolveStoredUiConversationIdentity(host, host.sessionKey);
}

export function setChatQueuePaused(host: Host, paused: boolean, scope = paneScope(host)): void {
  const owner = chatOutboxOwner(host);
  const candidates = [...owner.admissions.waitingRows(), ...(host.chatQueue ?? [])];
  const retained = new Set([
    ...owner.retainedQueueIds(host, scope),
    ...candidates.map(({ id }) => id),
  ]);
  const rows = new Set(
    [...(readParkedChatQueueRows(owner.ownerGatewayKey, scope) ?? [])].filter((id) =>
      retained.has(id),
    ),
  );
  const resumed: ChatQueueItem[] = [];
  // One folded bucket can contain several live destinations. Pause/resume changes only this pane's rows.
  for (const item of candidates) {
    const destination = item.sessionKey
      ? { sessionKey: item.sessionKey, agentId: item.agentId }
      : scope;
    if (!chatOutboxItemMatchesPane(host, destination, item)) {
      continue;
    }
    if (paused && !item.sendAttempts && !IN_FLIGHT.has(item.sendState)) {
      rows.add(item.id);
    } else if (rows.delete(item.id) && !paused) {
      resumed.push(item);
    }
  }
  if (!paused) {
    owner.admissions.resume(resumed);
  }
  replaceParkedChatQueueRows(owner.ownerGatewayKey, scope, rows);
  if (paused) {
    owner.admissions.cancelRequests(host, { sessionKey: host.sessionKey }, undefined, rows);
  }
  owner.publish();
}

export function parkedChatQueueRows(
  host: Host,
  scope = paneScope(host),
): ReadonlySet<string> | undefined {
  return readParkedChatQueueRows(outboxOwnerKey(host), scope);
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
  if (forgetParkedChatQueueItem(outboxOwnerKey(host), scope, id)) {
    chatOutboxOwner(host).publish();
  }
}
