import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope as Composer } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";

type RequestScope = ReturnType<typeof resolveUiConversationIdentity>;

type Reservation = {
  scope: RequestScope;
  runId: string;
  ordered: boolean;
  settled: Deferred;
  cancelled: boolean;
  row?: ChatQueueItem;
};

export class ChatOutboxAdmissions {
  private readonly requests = new Set<{
    host: Composer;
    client: Composer["client"];
    scope: RequestScope;
    runId: string;
    controller: AbortController;
  }>();

  private readonly reservations = new Set<Reservation>();

  private readonly pending = new Map<string, Set<string>>();
  private readonly settled = new Map<string, Set<() => void>>();

  constructor(private readonly onRequestReleased: () => void) {}

  get hasRequests(): boolean {
    return this.requests.size > 0 || this.reservations.size > 0;
  }

  get hasWaitingInput(): boolean {
    return [...this.reservations].some((entry) => entry.ordered && !entry.cancelled);
  }

  *waitingRows() {
    for (const { row, cancelled } of this.reservations) {
      if (row && !cancelled) {
        yield row;
      }
    }
  }

  reserve(scope: RequestScope, runId: string, kind: "text" | "payload") {
    const earlier = [...this.reservations].filter(
      (entry) =>
        entry.scope.sessionKey === scope.sessionKey &&
        entry.scope.agentId === scope.agentId &&
        !entry.cancelled,
    );
    if (!earlier.length && kind === "text") {
      return undefined;
    }
    for (const prior of earlier) {
      prior.ordered = true;
    }
    const entry: Reservation = {
      scope,
      runId,
      ordered: earlier.length > 0,
      settled: createDeferredCore(),
      cancelled: false,
    };
    this.reservations.add(entry);
    return Object.assign(entry, {
      earlier: earlier.length
        ? Promise.all(earlier.map((prior) => prior.settled.promise))
        : undefined,
      release: () => {
        if (this.reservations.delete(entry)) {
          entry.settled.resolve();
          this.onRequestReleased();
        }
      },
    });
  }

  beginRequest(host: Composer, scope: RequestScope, runId: string) {
    const request = {
      host,
      client: host.client,
      // Durable buckets fold opaque IDs; cancellation must retain the live destination.
      scope: resolveUiConversationIdentity(host, scope.sessionKey, scope.agentId),
      runId,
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
      for (const entry of this.reservations) {
        if (
          entry.scope.sessionKey === target.sessionKey &&
          entry.scope.agentId === target.agentId &&
          (!runId || entry.runId === runId) &&
          !(entry.row && parked?.has(entry.row.id))
        ) {
          entry.cancelled = true;
          entry.settled.resolve();
        }
      }
    }
    for (const request of this.requests) {
      const matches = target
        ? request.client === host.client &&
          request.scope.sessionKey === target.sessionKey &&
          request.scope.agentId === target.agentId
        : request.host === host;
      if (matches && (!runId || request.runId === runId)) {
        request.controller.abort();
      }
    }
  }

  hold(scope: StoredChatOutboxScope, ids: readonly string[], onSettled?: () => void): void {
    const key = storedChatOutboxScopeKey(scope);
    const pending = this.pending.get(key) ?? new Set<string>();
    ids.forEach((id) => pending.add(id));
    if (pending.size) {
      this.pending.set(key, pending);
      if (onSettled) {
        const callbacks = this.settled.get(key) ?? new Set<() => void>();
        callbacks.add(onSettled);
        this.settled.set(key, callbacks);
      }
    } else {
      onSettled?.();
    }
  }

  has(scope: StoredChatOutboxScope): boolean {
    return Boolean(this.pending.get(storedChatOutboxScopeKey(scope))?.size);
  }

  release(id: string): void {
    for (const [key, pending] of this.pending) {
      pending.delete(id);
      if (!pending.size) {
        this.pending.delete(key);
        const callbacks = this.settled.get(key);
        this.settled.delete(key);
        for (const callback of callbacks ?? []) {
          callback();
        }
      }
    }
  }
}
