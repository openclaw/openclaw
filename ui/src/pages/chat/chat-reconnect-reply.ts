import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  ownsPendingReconnectReply,
  pendingForegroundReply,
  pendingReconnectReplyHold,
  pendingReconnectRunId,
  reconcileReconnectIdentity,
  releasePendingReconnectReply,
} from "../../app/connection-bootstrap.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import type { ChatState } from "./chat-state-contract.ts";

export type RetainedReconnectReply = {
  client: GatewayBrowserClient;
  ownerKey: string;
  runId: string;
  scope: StoredChatOutboxScope;
  routingSessionKey: string | undefined;
  viewSessionKey: string;
  sessionId: string | null;
  rosterSessionId?: string | null;
  expiresAt: number;
  paintScheduled: boolean;
  settled?: true;
  silent?: { sessionId: string; epoch: number };
  readonly silentTerminalEpoch?: number;
};

const retained = new WeakMap<object, RetainedReconnectReply>();

export function retainReconnectReply(
  host: ChatState,
  runId: string | undefined,
  scope: StoredChatOutboxScope,
  routingSessionKey: string | undefined,
  sessionId?: string,
): void {
  const client = host.client;
  const hold = client && runId ? pendingReconnectReplyHold(client, host, runId) : undefined;
  if (
    !client ||
    !runId ||
    !hold ||
    (sessionId && hold.scope?.sessionId && sessionId !== hold.scope.sessionId) ||
    !visibleDeliverySessionMatches(host, scope, routingSessionKey) ||
    (sessionId && host.currentSessionId && host.currentSessionId !== sessionId)
  ) {
    return;
  }
  const previous = readRetainedReconnectReply(host);
  if (previous?.client === client && previous.runId === runId) {
    if (!previous.sessionId && sessionId) {
      previous.sessionId = sessionId;
    }
    return;
  }
  retained.set(host, {
    client,
    ownerKey: hold.scope?.ownerKey ?? outboxOwnerKey(host),
    runId,
    scope,
    routingSessionKey,
    viewSessionKey: host.sessionKey,
    sessionId: sessionId ?? host.currentSessionId ?? hold.scope?.sessionId ?? null,
    rosterSessionId: hold.scope?.rosterSessionId,
    expiresAt: hold.until,
    paintScheduled: false,
    get silentTerminalEpoch() {
      return this.silent?.sessionId === this.sessionId ? this.silent.epoch : undefined;
    },
  });
}

export function readRetainedReconnectReply(host: ChatState) {
  const reply = readReconnectReplyState(host);
  return reply?.settled ? undefined : reply;
}

export function readReconnectReplyState(
  host: ChatState,
  rosterSessionId?: string | null,
  rosterRunId?: string,
): RetainedReconnectReply | undefined {
  const reply = retained.get(host);
  if (!reply) {
    return undefined;
  }
  const client = host.client;
  const hold = client && pendingReconnectReplyHold(client, host, reply.runId);
  if (hold) {
    reply.expiresAt = hold.until;
  }
  const sessionId = reply.sessionId ?? host.currentSessionId ?? rosterSessionId ?? null;
  const observedRunId = host.chatRunId ?? rosterRunId;
  if (
    (!reply.settled && Date.now() >= reply.expiresAt) ||
    client !== reply.client ||
    client.offlineRecoveryRetired ||
    !areUiSessionKeysEquivalent(host.sessionKey, reply.viewSessionKey) ||
    (!reply.sessionId && sessionId && observedRunId && observedRunId !== reply.runId) ||
    !reconcileReconnectIdentity(reply, host.currentSessionId, rosterSessionId) ||
    (host.connected &&
      client.recoveryScopeReady &&
      (outboxOwnerKey(host) !== reply.ownerKey ||
        !visibleDeliverySessionMatches(host, reply.scope, reply.routingSessionKey)))
  ) {
    retained.delete(host);
    return undefined;
  }
  reply.sessionId = sessionId;
  return reply;
}

export function observeReconnectHistoryIdentity(
  host: ChatState,
  sessionId: string,
  summaryRunId: string | undefined,
  includesRun: (runId: string) => boolean,
): void {
  const previous = retained.get(host);
  const held = host.client && pendingReconnectRunId(host.client, host);
  if (held && previous?.runId !== held && includesRun(held)) {
    retainReconnectReply(
      host,
      held,
      resolveStoredUiConversationIdentity(host, host.sessionKey),
      host.sessionKey,
      sessionId,
    );
    return;
  }
  if (!previous || previous.sessionId) {
    return;
  }
  const observedRunId =
    summaryRunId && summaryRunId !== previous.runId && includesRun(previous.runId)
      ? previous.runId
      : summaryRunId;
  if (!readReconnectReplyState(host, sessionId, observedRunId)) {
    releasePendingReconnectReply(previous.client, host, previous.runId);
  }
}

export function retainSilentReconnectReply(
  host: ChatState,
  runId: string,
  scope: StoredChatOutboxScope,
  routingSessionKey: string,
  sessionId: string,
  bindingOwner?: string,
): void {
  const client = host.client;
  const hold = client && pendingReconnectReplyHold(client, host, runId);
  const ownerKey =
    hold?.scope?.ownerKey ?? (client?.recoveryScopeReady ? outboxOwnerKey(host) : undefined);
  const previous = retained.get(host);
  const knownSession = host.currentSessionId ?? hold?.scope?.sessionId;
  if (
    !hold ||
    !host.connected ||
    !ownerKey ||
    (bindingOwner && bindingOwner !== ownerKey) ||
    (knownSession && knownSession !== sessionId) ||
    (previous?.runId === runId && previous.sessionId && previous.sessionId !== sessionId) ||
    (previous && (previous.client !== client || previous.ownerKey !== ownerKey))
  ) {
    return;
  }
  retainReconnectReply(host, runId, scope, routingSessionKey, knownSession ?? undefined);
  const reply = readRetainedReconnectReply(host);
  if (reply?.runId === runId) {
    reply.silent = { sessionId, epoch: host.connectionEpoch };
    host.transcriptLoadingChanged?.();
  }
}

export function pendingReconnectPaint(host: ChatState, runId: string) {
  const reply = readRetainedReconnectReply(host);
  return reply?.paintScheduled &&
    reply.runId === runId &&
    ownsPendingReconnectReply(reply.client, host, runId)
    ? pendingForegroundReply(reply.client)
    : undefined;
}

export function settleStoppedReconnectReply(host: ChatState, stopped: ReadonlySet<string>): void {
  const client = host.client;
  const runId = client && pendingReconnectRunId(client, host);
  if (client && runId && stopped.has(runId)) {
    retainReconnectReply(
      host,
      runId,
      resolveStoredUiConversationIdentity(host, host.sessionKey),
      host.sessionKey,
      pendingReconnectReplyHold(client, host, runId)?.scope?.sessionId ?? undefined,
    );
  }
  const reply = readRetainedReconnectReply(host);
  if (reply && stopped.has(reply.runId)) {
    clearRetainedReconnectReply(host, reply);
  }
}

export function clearRetainedReconnectReply(
  host: ChatState,
  completed?: RetainedReconnectReply,
  notify = true,
): void {
  const reply = retained.get(host);
  if (completed && reply !== completed) {
    return;
  }
  if (completed?.sessionId) {
    completed.settled = true;
  } else if (reply) {
    retained.delete(host);
  }
  if (notify) {
    const client = completed?.client ?? host.client;
    const runId = completed?.runId ?? (client && pendingReconnectRunId(client, host));
    if (client && runId) {
      releasePendingReconnectReply(client, host, runId);
    }
    if (reply || runId) {
      host.transcriptLoadingChanged?.();
    }
  }
}
