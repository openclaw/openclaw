import type {
  GatewaySessionMessageSubscription,
  GatewaySessionMessageSubscriptionOptions,
} from "@openclaw/gateway-client/browser";
import { canSubscribeSessionApprovals } from "../app/session-approval-access.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import {
  GatewayBrowserClient,
  type GatewayBrowserClientOptions,
  type GatewayEventFrame,
} from "./gateway.ts";

const MAX_BOOT_EVENTS = 256;
const MAX_BOOT_BYTES = 2 * 1024 * 1024;
const MAX_BOOT_WAIT_MS = 10_000;
const boots = new WeakMap<GatewayBrowserClient, EarlyGateway>();
type SubscriptionOptions = GatewaySessionMessageSubscriptionOptions;
type Release = (run: () => Promise<void>) => Promise<void>;

export class EarlyGateway {
  readonly client: GatewayBrowserClient;
  private owner: GatewayBrowserClientOptions | undefined;
  private earlyCatalog: GatewayBrowserClientOptions["modelCatalog"];
  catalogStartedAt?: number;
  private closed: Parameters<NonNullable<GatewayBrowserClientOptions["onClose"]>>[0] | undefined;
  private events: GatewayEventFrame[] = [];
  private bytes = 0;
  private active = true;
  private draining = false;
  private paneBound = false;
  private subscription?: Promise<GatewaySessionMessageSubscription> | null;
  private subscriptionRuntime:
    | typeof import("../lib/sessions/session-message-subscriptions.runtime.ts")
    | undefined;
  private drop = (run: () => Promise<void>) => run();
  private readonly timeout: ReturnType<typeof setTimeout>;

  constructor(
    private readonly options: GatewayBrowserClientOptions,
    private readonly sessionKey: string,
    private history: GatewaySessionMessageSubscriptionOptions["initialHistory"],
    private readonly location: string,
  ) {
    const readCatalog = () => {
      if (this.owner) {
        return this.owner.modelCatalog;
      }
      this.catalogStartedAt = performance.now();
      return (this.earlyCatalog = options.modelCatalog);
    };
    const currentOptions = () => this.owner ?? options;
    this.client = new GatewayBrowserClient({
      ...options,
      clientName: options.clientName ?? "openclaw-control-ui",
      get chatTimeouts() {
        return currentOptions().chatTimeouts;
      },
      get knownModelCatalogRevision() {
        return currentOptions().knownModelCatalogRevision;
      },
      get foregroundReconnect() {
        return currentOptions().foregroundReconnect;
      },
      get modelCatalog() {
        return readCatalog();
      },
      get includeSessionMessageBodies() {
        return currentOptions().includeSessionMessageBodies;
      },
      onHello: (hello) => {
        this.closed = undefined;
        if (this.active && !this.retain(hello)) {
          return;
        }
        this.startHistory();
        this.owner?.onHello?.(hello, this.earlyCatalog);
      },
      onEvent: (event) => {
        if (!this.active) {
          this.owner?.onEvent?.(event);
        } else if (this.events.length >= MAX_BOOT_EVENTS) {
          this.fallback();
        } else if (this.retain(event)) {
          this.events.push(event);
        }
      },
      onClose: (info) => {
        this.earlyCatalog = undefined;
        this.catalogStartedAt = undefined;
        if (this.active && !this.owner && info.error && info.willRetry) {
          this.clearBuffer();
          if (this.retain(info)) {
            this.closed = info;
          }
          return;
        }
        if (this.retained) {
          this.retire();
          if (!this.owner) {
            if (!info.willRetry) {
              this.closed = info;
            }
            this.client.stop();
          }
        }
        this.owner?.onClose?.(info);
      },
      onRecoveryScopeChange: () => this.owner?.onRecoveryScopeChange?.(),
      onConnecting: () => this.owner?.onConnecting?.(),
      onReconnectScheduled: (delay) => this.owner?.onReconnectScheduled?.(delay),
      onGap: (info) => this.owner?.onGap?.(info),
      onRequestTiming: (timing) => this.owner?.onRequestTiming?.(timing),
    });
    this.timeout = setTimeout(
      () => (this.owner && !this.client.hello ? this.drain() : this.fallback()),
      MAX_BOOT_WAIT_MS,
    );
    boots.set(this.client, this);
    this.client.start();
  }

  startHistory(history = this.history): void {
    if (!history || !this.active || this.draining || this.subscription !== undefined) {
      return;
    }
    this.history = history;
    const hello = this.client.hello;
    if (
      !hello ||
      (this.options.offlineRecoveryScope &&
        this.client.offlineRecoveryScope !== this.options.offlineRecoveryScope)
    ) {
      return;
    }
    this.subscription = import("../lib/sessions/session-message-subscriptions.runtime.ts")
      .then((runtime) => {
        if (
          this.subscription === undefined ||
          this.client.hello !== hello ||
          (this.options.offlineRecoveryScope &&
            this.client.offlineRecoveryScope !== this.options.offlineRecoveryScope)
        ) {
          throw new Error("Early Gateway retired");
        }
        this.subscriptionRuntime = runtime;
        return runtime
          .getGatewaySessionMessageSubscriptionCoordinator(this.client, {
            keysEquivalent: areUiSessionKeysEquivalent,
          })
          .acquire(this.sessionKey, {
            initialHistory: history,
            releaseOnTimeout: (run) => this.drop(run),
            includeApprovals: canSubscribeSessionApprovals(hello, this.client.instanceId),
          });
      })
      .then((subscription) => {
        if (this.retained && !this.retain(subscription)) {
          throw new Error("Early Gateway retired");
        }
        return subscription;
      });
    void this.subscription.catch(() => undefined);
  }

  private get retained() {
    return this.active || Boolean(this.subscription);
  }

  private retain(value: unknown): boolean {
    this.bytes += JSON.stringify(value).length * 2;
    if (this.bytes <= MAX_BOOT_BYTES) {
      return true;
    }
    this.fallback();
    return false;
  }

  adopt(options: GatewayBrowserClientOptions): GatewayBrowserClient | null {
    if (
      (!this.active && !this.closed) ||
      this.owner ||
      !this.client.matchesTransport(options) ||
      globalThis.location?.href !== this.location ||
      (["token", "password", "bootstrapToken", "bootstrapProfile"] as const).some(
        (key) => options[key] !== this.options[key],
      )
    ) {
      this.closed = undefined;
      this.fallback();
      return null;
    }
    this.owner = options;
    const hello = this.client.hello;
    queueMicrotask(() => {
      if (this.closed) {
        const closed = this.closed;
        this.closed = undefined;
        this.owner?.onClose?.(closed);
      } else if (this.active && hello && this.client.hello === hello) {
        try {
          this.owner?.onHello?.(hello, this.earlyCatalog);
        } catch (error) {
          console.error("[gateway] hello handler error:", error);
        }
      }
    });
    return this.client;
  }

  bindPane(key: string, drop: Release) {
    if (this.paneBound || key !== this.sessionKey) {
      return undefined;
    }
    this.paneBound = true;
    this.drop = drop;
    return () => this.releaseUnclaimed();
  }

  reconcileLayout(owns: (key: string) => boolean, drop: Release) {
    if (!this.paneBound && !owns(this.sessionKey)) {
      this.drop = drop;
      this.releaseUnclaimed();
    }
  }

  private releaseUnclaimed() {
    const pending = this.subscription;
    if (pending === null || !boots.has(this.client)) {
      return;
    }
    this.subscription = undefined;
    this.drain();
    void pending?.then((handle) => this.release(handle)).catch(() => {});
  }

  private release(subscription: GatewaySessionMessageSubscription) {
    delete subscription.initialHistory;
    return this.drop(() =>
      this.subscriptionRuntime!.releaseGatewaySessionMessageSubscription(subscription),
    );
  }

  async takeSubscription(
    key: string,
    options: SubscriptionOptions,
    owns?: () => boolean,
    drop?: Release,
  ) {
    const pending = this.subscription;
    if (pending === null) {
      return null;
    }
    if (globalThis.location?.href !== this.location) {
      if (!owns?.()) {
        this.fallback();
        throw new Error("Early Gateway route changed");
      }
      this.drain();
    }
    if (key !== this.sessionKey || options.agentId?.trim() || options.mode) {
      return null;
    }
    if (!pending) {
      this.drain();
      return null;
    }
    this.subscription = null;
    const live = () =>
      this.subscription === null && (owns ? owns() && !options.signal?.aborted : this.active);
    const historyMatches = JSON.stringify(options.initialHistory) === JSON.stringify(this.history);
    if (this.owner && owns?.()) {
      this.drop = drop ?? this.drop;
      this.drain();
    }
    const release: GatewaySessionMessageSubscription[] = [];
    try {
      const subscription = await pending;
      const runtime = this.subscriptionRuntime;
      if (!runtime || !live()) {
        release.push(subscription);
        throw new Error("Early Gateway retired");
      }
      if (options.includeLiveToolOutput) {
        void (owns?.() && this.drain());
        release.push(subscription);
        const upgraded = await runtime
          .getGatewaySessionMessageSubscriptionCoordinator(this.client)
          .acquire(this.sessionKey, {
            includeApprovals: subscription.includeApprovals,
            includeLiveToolOutput: true,
            releaseOnTimeout: this.drop,
          });
        if (
          !live() ||
          (upgraded.approvalReplay !== undefined && !this.retain(upgraded.approvalReplay))
        ) {
          release.push(upgraded);
          throw new Error("Early Gateway connection retired");
        }
        return upgraded;
      }
      if (!historyMatches) {
        delete subscription.initialHistory;
      }
      return subscription;
    } finally {
      this.drain();
      for (const subscription of release) {
        await this.release(subscription);
      }
    }
  }

  private drain() {
    if (!this.subscription) {
      this.history = undefined;
      boots.delete(this.client);
    }
    if (this.draining) {
      return;
    }
    this.draining = true;
    const next = () => {
      if (!this.active) {
        return;
      }
      const event = this.events.shift();
      if (event) {
        try {
          this.owner?.onEvent?.(event);
        } catch (error) {
          console.error("[gateway] event handler error:", error);
        }
        queueMicrotask(next);
      } else {
        this.active = false;
        clearTimeout(this.timeout);
        this.bytes = 0;
      }
    };
    queueMicrotask(next);
  }

  private fallback() {
    if (!this.retained) {
      return;
    }
    this.retire();
    if (this.owner) {
      this.client.forceReconnect("early Gateway handoff retired");
    } else {
      this.client.stop();
    }
  }

  retire() {
    this.active = false;
    this.closed = undefined;
    clearTimeout(this.timeout);
    boots.delete(this.client);
    this.clearBuffer();
  }

  private clearBuffer() {
    this.events = [];
    this.bytes = 0;
    this.history = undefined;
    this.subscription = undefined;
    this.subscriptionRuntime?.resetGatewaySessionMessageSubscriptionCoordinator(this.client);
  }
}

export function getEarlyGateway(client: GatewayBrowserClient | null) {
  return client ? boots.get(client) : undefined;
}

export function takeEarlyGatewaySubscription(
  client: GatewayBrowserClient,
  key: string,
  options: GatewaySessionMessageSubscriptionOptions,
  owns?: () => boolean,
  drop?: Release,
): Promise<GatewaySessionMessageSubscription | null> | undefined {
  return boots.get(client)?.takeSubscription(key, options, owns, drop);
}
