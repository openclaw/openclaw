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

export function setChatQueuePaused(
  host: Host,
  paused: boolean,
  scope = paneScope(host),
  beforePersist?: () => void,
): void {
  const key = pauseKey(host, scope);
  const retained = new Set([
    ...chatOutboxOwner(host).retainedQueueIds(host, scope),
    ...(host.chatQueue ?? []).map((item) => item.id),
  ]);
  const pending = new Set(
    [...(parkedChatQueueRows(host, scope) ?? [])].filter((id) => retained.has(id)),
  );
  const rows = new Set(pending);
  const changed = new Set<string>();
  // One folded bucket can contain several live destinations. Pause/resume changes only this pane's rows.
  for (const item of host.chatQueue ?? []) {
    if (!retained.has(item.id) || !chatOutboxItemMatchesPane(host, scope, item)) {
      continue;
    }
    changed.add(item.id);
    if (paused && !item.sendAttempts && !IN_FLIGHT.has(item.sendState)) {
      rows.add(item.id);
      pending.add(item.id);
    } else {
      rows.delete(item.id);
    }
  }
  if (pending.size) {
    parkedRows.set(key, pending);
  } else {
    parkedRows.delete(key);
  }
  try {
    beforePersist?.();
  } finally {
    chatOutboxOwner(host).setPaused(host, scope, changed, rows, (applied) => {
      for (const id of applied) {
        if (!rows.has(id)) {
          pending.delete(id);
        }
      }
      if (pending.size) {
        parkedRows.set(key, pending);
      } else {
        parkedRows.delete(key);
      }
    });
  }
}

export function parkedChatQueueRows(
  host: Host,
  scope = paneScope(host),
): ReadonlySet<string> | undefined {
  const rows = new Set(parkedRows.get(pauseKey(host, scope)));
  for (const item of host.chatQueue ?? []) {
    if (item.sendPaused && chatOutboxItemMatchesPane(host, scope, item)) {
      rows.add(item.id);
    }
  }
  return rows.size ? rows : undefined;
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
  const parked = parkedRows.get(pauseKey(host, scope));
  return queue.find(
    (entry) =>
      (fresh?.has(entry.id) ||
        (!(parked?.has(entry.id) || entry.sendPaused) &&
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
  const pending = new Set(parkedChatQueueRows(host, scope));
  const rows = new Set(pending);
  if (!rows.delete(id)) {
    return;
  }
  parkedRows.set(key, pending);
  chatOutboxOwner(host).setPaused(host, scope, new Set([id]), rows, (applied) => {
    for (const appliedId of applied) {
      if (!rows.has(appliedId)) {
        pending.delete(appliedId);
      }
    }
    if (pending.size) {
      parkedRows.set(key, pending);
    } else {
      parkedRows.delete(key);
    }
  });
}
