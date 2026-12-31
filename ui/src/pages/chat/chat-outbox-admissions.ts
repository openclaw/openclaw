import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.js";
import { chatQueueOrderKey, compareChatQueueOrder } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope as Composer } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { setSessionCacheValue } from "./session-cache.ts";

type RequestScope = ReturnType<typeof resolveUiConversationIdentity>;
type QueuedReply = {
  runId: string;
  sessionId?: string;
  order: number;
  route: string;
  agentId?: string;
  generation: number;
};

const queuedReplies = new WeakMap<NonNullable<Composer["client"]>, Map<string, QueuedReply>>();

function replyKey(host: Composer, scope: RequestScope) {
  return JSON.stringify([outboxOwnerKey(host), scope.sessionKey, scope.agentId]);
}

function sameScope(a: RequestScope, b: RequestScope) {
  return a.sessionKey === b.sessionKey && a.agentId === b.agentId;
}

export type Reservation = {
  scope: RequestScope;
  runId: string;
  ordered: boolean;
  parkable: boolean;
  settled: Deferred<string>;
  cancelled?: "discarded" | "interrupted";
  isParked?: () => boolean | undefined;
  displaced?: () => boolean;
  row?: ChatQueueItem;
  sourceId?: string;
  verify?: () => "admitted" | "missing" | "unverified";
  wake?: () => Promise<void>;
};

function blocksSteer(entry: Reservation): boolean {
  return Boolean(entry.verify) || entry.row?.queueMode === "steer";
}

export class ChatOutboxAdmissions {
  private readonly requests = new Set<{
    host: Composer;
    client: Composer["client"];
    scope: RequestScope;
    runId: string;
    lifetime?: "presentation";
    controller: AbortController;
  }>();

  private readonly reservations = new Set<Reservation>();

  private readonly holds = new Map<string, { ids: Set<string>; callbacks: Set<() => void> }>();

  constructor(private readonly onRequestReleased: () => void) {}

  rememberQueuedReply(host: Composer, reply: QueuedReply) {
    if (!host.client) {
      return;
    }
    const replies = queuedReplies.get(host.client) ?? new Map<string, QueuedReply>();
    const scope = resolveUiConversationIdentity(host, reply.route, reply.agentId);
    setSessionCacheValue(replies, replyKey(host, scope), reply);
    queuedReplies.set(host.client, replies);
  }

  queuedReply(host: Composer & { sessionKey: string }) {
    const scope = resolveUiConversationIdentity(host, host.sessionKey);
    return host.client ? queuedReplies.get(host.client)?.get(replyKey(host, scope)) : undefined;
  }

  get hasRequests(): boolean {
    return this.requests.size > 0 || this.reservations.size > 0;
  }

  get hasWaitingInput(): boolean {
    return [...this.reservations].some(
      (entry) =>
        entry.cancelled === "interrupted" ||
        (!entry.cancelled && (entry.ordered || entry.parkable)),
    );
  }

  *waitingRows() {
    for (const { row, parkable, cancelled } of this.reservations) {
      if (row && parkable && !cancelled) {
        yield row;
      }
    }
  }

  submissionOrder(scope: RequestScope, createdAt: number) {
    let order = createdAt;
    for (const entry of this.reservations) {
      if (entry.row && !entry.cancelled && sameScope(entry.scope, scope)) {
        const prior = chatQueueOrderKey(entry.row);
        if (prior >= order && entry.row.createdAt <= createdAt) {
          order = prior + 1;
        }
      }
    }
    return order;
  }

  deliveryBarrier(
    host: Composer,
    scope: StoredChatOutboxScope,
    item: ChatQueueItem,
    steered: boolean,
  ) {
    for (const entry of this.reservations) {
      const { row, verify } = entry;
      if (row?.id === item.id) {
        if (verify && verify() !== "admitted") {
          return "unverified" as const;
        }
        continue;
      }
      if (
        row &&
        !entry.cancelled &&
        (!steered || blocksSteer(entry)) &&
        compareChatQueueOrder(row, item) < 0 &&
        !entry.isParked?.() &&
        sameScope(
          entry.scope,
          resolveUiConversationIdentity(
            host,
            item.routingSessionKey ?? scope.sessionKey,
            scope.agentId,
          ),
        )
      ) {
        return entry;
      }
    }
    return undefined;
  }

  pending(id: string) {
    for (const entry of this.reservations) {
      if (entry.verify && (entry.row?.id === id || entry.sourceId === id)) {
        return entry;
      }
    }
    return undefined;
  }

  verifyForMutation(id: string) {
    const entry = this.pending(id);
    if (!entry) {
      return "admitted";
    }
    return !entry.sourceId && entry.verify ? entry.verify() : "unverified";
  }

  canMutate(id: string): boolean {
    return this.verifyForMutation(id) === "admitted";
  }

  verifyPending(host: Composer & { sessionKey: string }): boolean {
    for (const entry of this.reservations) {
      if (
        entry.verify &&
        sameScope(entry.scope, resolveUiConversationIdentity(host, host.sessionKey)) &&
        entry.verify() === "unverified"
      ) {
        return false;
      }
    }
    return true;
  }

  reserve(
    scope: RequestScope,
    runId: string,
    kind: "text" | "payload",
    repeatsDraft?: (entry: Reservation) => boolean | undefined,
  ) {
    const earlier: Reservation[] = [];
    for (const entry of this.reservations) {
      if (entry.cancelled || !sameScope(entry.scope, scope)) {
        continue;
      }
      const repeat = repeatsDraft?.(entry);
      const result = entry.verify?.();
      if (result === "missing") {
        continue;
      }
      if (repeat) {
        return false;
      }
      if (!entry.isParked?.() && (result !== "admitted" || entry.row?.queueMode === "steer")) {
        earlier.push(entry);
      }
    }
    if (!earlier.length && kind === "text") {
      return undefined;
    }
    for (const prior of earlier) {
      prior.ordered = true;
      prior.parkable ||= kind === "payload";
    }
    return this.track(scope, runId, earlier);
  }

  track(scope: RequestScope, runId: string, earlier: Reservation[] = []) {
    const entry: Reservation = {
      scope,
      runId,
      ordered: earlier.length > 0,
      parkable: earlier.length > 0,
      settled: createDeferredCore<string>(),
    };
    this.reservations.add(entry);
    return Object.assign(entry, {
      waitForPredecessors(steer: boolean) {
        const waiting = steer ? earlier.filter(blocksSteer) : earlier;
        return waiting.length
          ? Promise.all(waiting.map((prior) => prior.settled.promise))
          : undefined;
      },
      release: () => {
        if (this.reservations.delete(entry)) {
          entry.settled.resolve(entry.runId);
          this.onRequestReleased();
        }
      },
    });
  }

  beginRequest(host: Composer, scope: RequestScope, runId: string, lifetime?: "presentation") {
    const request = {
      host,
      client: host.client,
      // Durable buckets fold opaque IDs; cancellation must retain the live destination.
      scope: resolveUiConversationIdentity(host, scope.sessionKey, scope.agentId),
      runId,
      lifetime,
      controller: new AbortController(),
    };
    this.requests.add(request);
    return {
      signal: request.controller.signal,
      release: () => {
        this.requests.delete(request);
        this.onRequestReleased();
      },
    };
  }

  endPresentation(host: Composer): void {
    for (const request of this.requests) {
      if (request.host === host && request.lifetime === "presentation") {
        request.controller.abort();
      }
    }
  }

  cancelRequests(
    host: Composer,
    scope?: RequestScope,
    runId?: string,
    parked?: ReadonlySet<string>,
  ): void {
    const target = scope
      ? resolveUiConversationIdentity(host, scope.sessionKey, scope.agentId)
      : undefined;
    if (target) {
      const replies = host.client && queuedReplies.get(host.client);
      const key = replyKey(host, target);
      if (replies && (!runId || replies.get(key)?.runId === runId)) {
        replies.delete(key);
      }
      for (const entry of this.reservations) {
        if (!sameScope(entry.scope, target) || (runId && entry.runId !== runId)) {
          continue;
        }
        if (entry.row && parked?.has(entry.row.id)) {
          entry.ordered = true;
          continue;
        }
        if (!entry.cancelled || !parked) {
          entry.cancelled = parked && entry.displaced?.() ? "interrupted" : "discarded";
        }
        entry.settled.resolve(entry.runId);
      }
    }
    for (const request of this.requests) {
      const matches = target
        ? request.client === host.client && sameScope(request.scope, target)
        : request.host === host;
      if (matches && (!runId || request.runId === runId)) {
        request.controller.abort();
      }
    }
  }

  hold(scope: StoredChatOutboxScope, ids: readonly string[], onSettled?: () => void): void {
    const key = storedChatOutboxScopeKey(scope);
    const hold = this.holds.get(key) ?? {
      ids: new Set<string>(),
      callbacks: new Set<() => void>(),
    };
    ids.forEach((id) => hold.ids.add(id));
    if (!hold.ids.size) {
      onSettled?.();
      return;
    }
    this.holds.set(key, hold);
    if (onSettled) {
      hold.callbacks.add(onSettled);
    }
  }

  has(scope: StoredChatOutboxScope): boolean {
    return this.holds.has(storedChatOutboxScopeKey(scope));
  }

  release(id: string): void {
    for (const [key, { ids, callbacks }] of this.holds) {
      if (ids.delete(id) && !ids.size) {
        this.holds.delete(key);
        for (const callback of callbacks) {
          callback();
        }
      }
    }
  }
}
