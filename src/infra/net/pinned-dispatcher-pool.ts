import { channel } from "node:diagnostics_channel";
import type { Dispatcher } from "undici";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../../llm/model-transport-context.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { closeDispatcher } from "./ssrf.js";

const PROVIDER_DISPATCHER_POOL_MAX_ENTRIES = 16;
const PROVIDER_DISPATCHER_POOL_IDLE_TTL_MS = 60_000;

const requestCreated = channel("undici:request:create");

export type PinnedDispatcherLease = {
  dispatcher: Dispatcher;
  reused: boolean;
  release: () => Promise<void>;
};

type PinnedDispatcherPoolEntry = {
  key: string;
  dispatcher: Dispatcher;
  activeLeases: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closePromise?: Promise<void>;
};

/**
 * Bounded cache of reusable DNS-pinned dispatchers.
 *
 * Callers must perform fresh DNS and SSRF validation before every acquisition
 * and include the resulting origin, address set, and connection policy in the key.
 */
export class PinnedDispatcherPool {
  private readonly entries = new Map<string, PinnedDispatcherPoolEntry>();
  private closed = false;

  // Streaming uploads must pull from the caller's context, not the detached pool.
  supportsBody(body: unknown): boolean {
    return !(typeof body === "object" && body !== null && Symbol.asyncIterator in body);
  }

  acquire(params: {
    key: string;
    createDispatcher: () => Dispatcher;
  }): PinnedDispatcherLease | undefined {
    if (this.closed) {
      return undefined;
    }

    const existing = this.entries.get(params.key);
    if (existing) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
      existing.activeLeases += 1;
      // Map insertion order is the cache's LRU order.
      this.entries.delete(existing.key);
      this.entries.set(existing.key, existing);
      return this.createLease(existing, true);
    }

    if (this.entries.size >= PROVIDER_DISPATCHER_POOL_MAX_ENTRIES) {
      const idleEntry = [...this.entries.values()].find((entry) => entry.activeLeases === 0);
      if (idleEntry) {
        this.retireEntry(idleEntry);
      }
    }
    if (this.entries.size >= PROVIDER_DISPATCHER_POOL_MAX_ENTRIES) {
      // Never evict a live stream merely to satisfy the reusable-cache cap.
      return undefined;
    }

    const dispatcher = params.createDispatcher();
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (options, handler) => {
      const transport = requestCreated.hasSubscribers ? getModelTransportContext() : undefined;
      const identity = transport && {
        requestId: transport.requestId,
        runId: transport.runId,
        sessionKey: transport.sessionKey,
      };
      const send = () => dispatch(options, handler);
      return runInDetachedAsyncContext(() =>
        identity ? withModelTransportContext(identity, send) : send(),
      );
    };
    const entry: PinnedDispatcherPoolEntry = {
      key: params.key,
      dispatcher,
      activeLeases: 1,
    };
    this.entries.set(entry.key, entry);
    return this.createLease(entry, false);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      entries.map((entry) => {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
        // Explicit lifecycle shutdown is bounded by closeDispatcher and must not
        // wait indefinitely for an abandoned response-body finalizer.
        return this.startClose(entry);
      }),
    );
  }

  private createLease(entry: PinnedDispatcherPoolEntry, reused: boolean): PinnedDispatcherLease {
    let released = false;
    return {
      dispatcher: entry.dispatcher,
      reused,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        entry.activeLeases -= 1;
        if (entry.activeLeases > 0) {
          return;
        }
        if (this.closed || this.entries.get(entry.key) !== entry) {
          await this.startClose(entry);
          return;
        }
        entry.idleTimer = runInDetachedAsyncContext(() =>
          setTimeout(() => this.retireEntry(entry), PROVIDER_DISPATCHER_POOL_IDLE_TTL_MS),
        ).unref();
      },
    };
  }

  private retireEntry(entry: PinnedDispatcherPoolEntry): void {
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    if (entry.activeLeases === 0) {
      void this.startClose(entry);
    }
  }

  private startClose(entry: PinnedDispatcherPoolEntry): Promise<void> {
    entry.closePromise ??= runInDetachedAsyncContext(() => closeDispatcher(entry.dispatcher));
    return entry.closePromise;
  }
}
