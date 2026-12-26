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
export const CONTROL_UI_HISTORY_TIMEOUT_MS = 45_000;
const boots = new WeakMap<GatewayBrowserClient, EarlyGateway>();

export class EarlyGateway {
  readonly client: GatewayBrowserClient;
  private owner: GatewayBrowserClientOptions | undefined;
  private earlyCatalog: GatewayBrowserClientOptions["modelCatalog"];
  private closed: Parameters<NonNullable<GatewayBrowserClientOptions["onClose"]>>[0] | undefined;
  private events: GatewayEventFrame[] | undefined = [];
  private bytes = 0;
  private active = true;
  private draining?: Promise<void>;
  private subscription: Promise<GatewaySessionMessageSubscription> | undefined;
  private receipt: {
    sentAt?: number;
    retainFailedCleanup?: GatewaySessionMessageSubscriptionOptions["retainFailedCleanup"];
  } = {};
  private subscriptionRuntime:
    | typeof import("../lib/sessions/session-message-subscriptions.runtime.ts")
    | undefined;
  private readonly timeout: ReturnType<typeof setTimeout>;

  constructor(
    private readonly options: GatewayBrowserClientOptions,
    private readonly sessionKey: string,
    private history: GatewaySessionMessageSubscriptionOptions["initialHistory"],
    private readonly location: string,
  ) {
    const readCatalog = () =>
      this.owner ? this.owner.modelCatalog : (this.earlyCatalog = options.modelCatalog);
    const currentOptions = () => this.owner ?? options;
    this.client = new GatewayBrowserClient({
      ...options,
      clientName: options.clientName ?? "openclaw-control-ui",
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
        if (!this.events || !this.active) {
          this.owner?.onEvent?.(event);
        } else if (this.events.length >= MAX_BOOT_EVENTS) {
          this.fallback();
        } else if (this.retain(event)) {
          this.events.push(event);
        }
      },
      onClose: (info) => {
        this.earlyCatalog = undefined;
        if (this.active && !this.owner && info.error && info.willRetry) {
          this.history = undefined;
          this.clearBuffer();
          if (this.retain(info)) {
            this.closed = info;
          }
          return;
        }
        if (this.active) {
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
      () => (this.owner && !this.client.hello ? void this.drain() : this.fallback()),
      MAX_BOOT_WAIT_MS,
    );
    boots.set(this.client, this);
    this.client.start();
  }

  startHistory(history = this.history): void {
    if (!history || !this.active || this.draining || this.subscription) {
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
    const receipt = this.receipt;
    this.subscription = import("../lib/sessions/session-message-subscriptions.runtime.ts")
      .then((runtime) => {
        if (
          !this.active ||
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
            opening: {
              timeoutMs: CONTROL_UI_HISTORY_TIMEOUT_MS,
              onSent: (sentAt) => {
                receipt.sentAt = sentAt;
              },
            },
            retainFailedCleanup: (retry) =>
              receipt.retainFailedCleanup?.(retry) ?? (() => undefined),
            includeApprovals: canSubscribeSessionApprovals(hello, this.client.instanceId),
          });
      })
      .then((subscription) => {
        if (!this.active || !this.retain(subscription)) {
          throw new Error("Early Gateway retired");
        }
        return subscription;
      });
    void this.subscription.catch(() => undefined);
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

  async takeSubscription(key: string, options: GatewaySessionMessageSubscriptionOptions) {
    if (!this.active) {
      return null;
    }
    if (globalThis.location?.href !== this.location) {
      this.fallback();
      throw new Error("Early Gateway route changed");
    }
    if (key !== this.sessionKey || options.agentId?.trim() || options.mode) {
      return null;
    }
    const pending = this.subscription;
    this.subscription = undefined;
    if (!pending) {
      await this.drain();
      return null;
    }
    const historyMatches = JSON.stringify(options.initialHistory) === JSON.stringify(this.history);
    const receipt = this.receipt;
    this.receipt = {};
    receipt.retainFailedCleanup = options.retainFailedCleanup;
    try {
      if (this.owner) {
        this.draining = this.deliverEvents();
      }
      const adoptHistory = options.opening?.onSent;
      let deadline = options.opening?.deadline;
      const subscription = await pending.finally(() => {
        if (receipt.sentAt !== undefined) {
          deadline = adoptHistory?.(receipt.sentAt) || deadline;
        }
      });
      const runtime = this.subscriptionRuntime;
      if (!this.active || !runtime) {
        throw new Error("Early Gateway retired");
      }
      if (options.includeLiveToolOutput) {
        const coordinator = runtime.getGatewaySessionMessageSubscriptionCoordinator(this.client);
        const upgraded = await coordinator
          .acquire(this.sessionKey, {
            includeApprovals: subscription.includeApprovals,
            includeLiveToolOutput: true,
            opening: { deadline, cleanupByCaller: true },
            signal: options.signal,
          })
          .finally(() => coordinator.abandon(subscription, options.retainFailedCleanup));
        if (
          !this.active ||
          (upgraded.approvalReplay !== undefined && !this.retain(upgraded.approvalReplay))
        ) {
          throw new Error("Early Gateway connection retired");
        }
        if (adoptHistory && historyMatches && upgraded.key === subscription.key) {
          upgraded.initialHistory = subscription.initialHistory;
        }
        return upgraded;
      }
      if (!historyMatches) {
        delete subscription.initialHistory;
      }
      return subscription;
    } finally {
      await this.drain();
    }
  }

  private async drain() {
    await (this.draining ??= this.deliverEvents());
    this.active = false;
    this.bytes = 0;
  }

  private deliverEvents() {
    boots.delete(this.client);
    clearTimeout(this.timeout);
    const { resolve, promise } = Promise.withResolvers<void>();
    const next = () => {
      if (!this.active) {
        resolve();
        return;
      }
      const event = this.events?.shift();
      if (event) {
        try {
          this.owner?.onEvent?.(event);
        } catch (error) {
          console.error("[gateway] event handler error:", error);
        }
        queueMicrotask(next);
      } else {
        this.events = undefined;
        resolve();
      }
    };
    queueMicrotask(next);
    return promise;
  }

  private fallback() {
    if (!this.active) {
      return;
    }
    this.retire();
    if (this.owner) {
      this.client.forceReconnect("early Gateway handoff retired");
    } else {
      this.client.stop();
    }
  }

  private retire() {
    this.active = false;
    this.closed = undefined;
    clearTimeout(this.timeout);
    boots.delete(this.client);
    this.clearBuffer();
  }

  private clearBuffer() {
    this.events = [];
    this.bytes = 0;
    this.subscription = undefined;
    this.receipt = {};
    this.subscriptionRuntime?.resetGatewaySessionMessageSubscriptionCoordinator(this.client);
  }
}

export function takeEarlyGatewaySubscription(
  client: GatewayBrowserClient,
  key: string,
  options: GatewaySessionMessageSubscriptionOptions,
): Promise<GatewaySessionMessageSubscription | null> | undefined {
  return boots.get(client)?.takeSubscription(key, options);
}
