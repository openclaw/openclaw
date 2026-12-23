import { channel } from "node:diagnostics_channel";
import type { Dispatcher } from "undici";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../../llm/model-transport-context.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveOutboundHttpFamily, withOutboundHttpFamily } from "./outbound-http-body-metrics.js";
import { closeTrackedDispatcher } from "./ssrf.js";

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
  originDispatchers: Set<Dispatcher>;
  activeLeases: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closePromise?: Promise<void>;
};

export class PinnedDispatcherPool {
  private readonly entries = new Map<string, PinnedDispatcherPoolEntry>();
  private closed = false;

  acquire(params: {
    key: string;
    createDispatcher: (onOriginDispatcher?: (dispatcher: Dispatcher) => void) => Dispatcher;
  }): PinnedDispatcherLease | undefined {
    if (this.closed) {
      return undefined;
    }

    const existing = this.entries.get(params.key);
    if (existing) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
      existing.activeLeases += 1;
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
      return undefined;
    }

    const originDispatchers = new Set<Dispatcher>();
    const dispatcher = params.createDispatcher((child) => {
      for (const tracked of originDispatchers) {
        if (Reflect.get(tracked, "destroyed") === true) {
          originDispatchers.delete(tracked);
        }
      }
      originDispatchers.add(child);
    });
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (options, handler) => {
      const family = resolveOutboundHttpFamily();
      const transport = requestCreated.hasSubscribers ? getModelTransportContext() : undefined;
      const identity = transport && {
        requestId: transport.requestId,
        runId: transport.runId,
        sessionKey: transport.sessionKey,
      };
      const send = () => withOutboundHttpFamily(family, () => dispatch(options, handler));
      return runInDetachedAsyncContext(() =>
        identity ? withModelTransportContext(identity, send) : send(),
      );
    };
    const entry: PinnedDispatcherPoolEntry = {
      key: params.key,
      dispatcher,
      originDispatchers,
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
    entry.closePromise ??= runInDetachedAsyncContext(() =>
      closeTrackedDispatcher(entry.dispatcher, entry.originDispatchers),
    );
    return entry.closePromise;
  }
}
