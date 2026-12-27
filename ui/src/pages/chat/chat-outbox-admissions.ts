import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope as Composer } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";

type RequestScope = ReturnType<typeof resolveUiConversationIdentity>;

export class ChatOutboxAdmissions {
  private readonly requests = new Set<{
    host: Composer;
    client: Composer["client"];
    scope: RequestScope;
    runId: string;
    controller: AbortController;
    restoreComposer?: () => void;
  }>();

  private readonly pending = new Map<string, Set<string>>();
  private readonly settled = new Map<string, Set<() => void>>();

  constructor(private readonly onRequestReleased: () => void) {}

  get hasRequests(): boolean {
    return this.requests.size > 0;
  }

  beginRequest(host: Composer, scope: RequestScope, runId: string, restoreComposer?: () => void) {
    const request = {
      host,
      client: host.client,
      // Durable buckets fold opaque IDs; cancellation must retain the live destination.
      scope: resolveUiConversationIdentity(host, scope.sessionKey, scope.agentId),
      runId,
      controller: new AbortController(),
      restoreComposer,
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

  interruptComposerWaits(host: Composer): void {
    for (const request of [...this.requests].toReversed()) {
      if (request.host === host && request.restoreComposer && !request.controller.signal.aborted) {
        request.controller.abort();
        request.restoreComposer();
      }
    }
  }

  cancelRequests(host: Composer, scope?: RequestScope, runId?: string): void {
    const target = scope
      ? resolveUiConversationIdentity(host, scope.sessionKey, scope.agentId)
      : undefined;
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
