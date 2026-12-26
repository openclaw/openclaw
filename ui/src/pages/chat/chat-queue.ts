import { sanitizeChatSendMessageInput } from "../../../../src/gateway/chat-input-sanitize.js";
import { getControlUiSendTiming } from "../../app/interaction-timing.ts";
import { compareChatQueueOrder, isMovableChatQueueItem } from "../../lib/chat/chat-queue-order.ts";
import type {
  ChatAttachment,
  ChatQueueDisplayItem,
  ChatQueueItem,
} from "../../lib/chat/chat-types.ts";
import { readStoredChatOutboxResult } from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import type { SenderIdentity } from "../../lib/chat/sender-label.ts";
import type { SessionScopeHost } from "../../lib/sessions/index.ts";
import { scopedAgentIdForSession } from "../../lib/sessions/navigation.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";

type ChatQueueSessionHost = {
  chatQueue: ChatQueueItem[];
  chatAttachments?: ChatAttachment[];
  chatRunId?: string | null;
  chatSending?: boolean;
  chatSendingScopeKey?: string | null;
} & ChatComposerScope & { sessionKey: string };
export type ChatQueueScopedSessionHost = ChatQueueSessionHost & SessionScopeHost;

export function isNonSteerableTextSlashCommand(item: {
  text: string;
  widgetPrompt?: true;
  intent?: unknown;
}): boolean {
  if (item.widgetPrompt || item.intent) {
    return false;
  }
  const sanitized = sanitizeChatSendMessageInput(item.text);
  return sanitized.ok && sanitized.message.trim().startsWith("/");
}

export function isSteerableQueuedMessage(item: ChatQueueDisplayItem): boolean {
  if (item.serverQueued) {
    return (
      !item.serverTextSlashCommand &&
      item.waitingFor !== "automation" &&
      Boolean(item.pendingRunId) &&
      !item.cancelled &&
      !item.removing
    );
  }
  return isMovableChatQueueItem(item) && item.sendState !== "failed" && !item.localCommandName;
}

export function steerableQueuedMessage(
  queue: readonly ChatQueueItem[],
  pausedQueueIds: ReadonlySet<string> | undefined,
): ChatQueueItem | undefined {
  return queue
    .toSorted(compareChatQueueOrder)
    .find((item) => !pausedQueueIds?.has(item.id) && isSteerableQueuedMessage(item));
}

export function anyChatOutboxPaneMatches<T extends ChatQueueScopedSessionHost>(
  host: T,
  matches: (pane: T) => boolean,
): boolean {
  return matches(host) || chatOutboxOwner(host).anyPane((pane) => matches(pane as T));
}

export function keepVolatileQueuedMessage(
  host: ChatQueueScopedSessionHost,
  sessionKey: string,
  item: ChatQueueItem,
  agentId?: string,
  options: { retryable?: boolean } = {},
): ChatQueueItem {
  const scope = resolveStoredUiConversationIdentity(host, sessionKey, agentId ?? item.agentId);
  const owner = chatOutboxOwner(host);
  return options.retryable ? owner.keep(host, scope, item, true) : owner.stage(host, scope, item);
}

export function enqueueChatMessage(
  host: ChatQueueScopedSessionHost,
  text: string,
  refreshSessions?: boolean,
  localCommand?: { args: string; name: string },
  sender?: SenderIdentity,
): ChatQueueItem | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  const item: ChatQueueItem = {
    id: generateUUID(),
    text: trimmed,
    createdAt: Date.now(),
    refreshSessions,
    localCommandArgs: localCommand?.args,
    localCommandName: localCommand?.name,
    sessionKey: host.sessionKey,
    routingSessionKey: resolveUiConversationIdentity(host, host.sessionKey).sessionKey,
    agentId: scopedAgentIdForSession(host, host.sessionKey),
    ...(sender ? { sender } : {}),
  };
  return keepVolatileQueuedMessage(host, host.sessionKey, item, item.agentId);
}

export function readChatQueueForScope(
  host: ChatQueueScopedSessionHost,
  sessionKey: string,
  agentId?: string,
): ChatQueueItem[] {
  const scope = resolveStoredUiConversationIdentity(host, sessionKey, agentId);
  return chatOutboxOwner(host).snapshot(host, scope);
}

export function locateVisibleQueuedMessage(host: ChatQueueScopedSessionHost, id: string) {
  const located = chatOutboxOwner(host).locate(host, id);
  return located && chatOutboxItemMatchesPane(host, located.scope, located.item)
    ? located
    : undefined;
}

export function readQueuedMessageById(
  host: ChatQueueScopedSessionHost,
  id: string,
): ChatQueueItem | null {
  return chatOutboxOwner(host).locate(host, id)?.item ?? null;
}

export function updateQueuedMessage(
  host: ChatQueueScopedSessionHost,
  id: string,
  update: (item: ChatQueueItem) => ChatQueueItem,
  onPersistence?: Parameters<ReturnType<typeof chatOutboxOwner>["update"]>[2],
): ChatQueueItem | null {
  return chatOutboxOwner(host).update(host, [{ id, update }], onPersistence)?.[0] ?? null;
}

export function excludeComposerAttachments(
  host: { chatAttachments?: ChatAttachment[] },
  attachments: readonly ChatAttachment[] | undefined,
): ChatAttachment[] | undefined {
  if (!attachments?.length) {
    return attachments ? [] : undefined;
  }
  const retainedIds = new Set((host.chatAttachments ?? []).map((attachment) => attachment.id));
  return attachments.filter((attachment) => !retainedIds.has(attachment.id));
}

export function removeQueuedMessage(
  host: ChatQueueScopedSessionHost,
  id: string,
  options?: { discard?: boolean },
) {
  const item = readQueuedMessageById(host, id);
  const removed = item ? chatOutboxOwner(host).remove(host, id, options) : null;
  if (removed) {
    if (options?.discard && removed.sendRunId) {
      getControlUiSendTiming(removed.sendRunId)?.cancel();
    }
    releaseChatAttachmentPayloads(excludeComposerAttachments(host, removed.attachments));
  }
  return removed ? ("removed" as const) : item ? ("rejected" as const) : ("absent" as const);
}

export function removeDeliveredQueuedChatSendForRun(
  host: ChatQueueScopedSessionHost,
  runId: string | undefined,
  scope: StoredChatOutboxScope,
): "retired" | "stale" | "storage-failed" {
  const match = readDeliveredQueuedChatSendForRun(host, runId, scope);
  if (match === "storage-failed") {
    return match;
  }
  if (!match) {
    return "retired";
  }
  let failed = false;
  const removed = chatOutboxOwner(host).remove(host, match.id, {
    onPersistence: (outcome) => {
      failed = outcome === "failed" || outcome === "unverified";
    },
  });
  if (!removed) {
    return failed ? "storage-failed" : "stale";
  }
  releaseChatAttachmentPayloads(excludeComposerAttachments(host, removed.attachments));
  return "retired";
}

export function readDeliveredQueuedChatSendForRun(
  host: ChatQueueScopedSessionHost,
  runId: string | undefined,
  scope: StoredChatOutboxScope,
): ChatQueueItem | null | "storage-failed" {
  if (!runId) {
    return null;
  }
  const result = readStoredChatOutboxResult(host, scope);
  return result.status === "unavailable"
    ? "storage-failed"
    : (result.outbox?.queue.find((candidate) => candidate.sendRunId === runId) ?? null);
}

export function clearPendingQueueItemsForRun(
  host: ChatQueueScopedSessionHost,
  runId: string | undefined,
) {
  if (!runId) {
    return;
  }
  const removed = chatOutboxOwner(host).retirePendingRun(host, runId);
  for (const item of removed) {
    releaseChatAttachmentPayloads(excludeComposerAttachments(host, item.attachments));
  }
}
