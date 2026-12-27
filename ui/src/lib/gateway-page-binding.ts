import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { subscribeGatewayReconnect } from "../app/page-gateway.ts";
import { isGatewayAvailable } from "./gateway-availability.ts";
import {
  createGatewayConnectionLifecycle,
  type GatewayConnectionScope,
} from "./gateway-connection-lifecycle.ts";
import { listen } from "./reactive/listener.ts";

export type GatewayPageChange = {
  readonly snapshot: ApplicationGatewaySnapshot;
  readonly initial: boolean;
  readonly sourceChanged: boolean;
  readonly clientChanged: boolean;
  readonly connectionChanged: boolean;
  readonly identityChanged: boolean;
  readonly presentationChanged: boolean;
  readonly becameConnected: boolean;
  readonly becameAvailable: boolean;
};

export type GatewayPageBindingOptions = {
  getGateway: () => ApplicationContext["gateway"] | null | undefined;
  onIdentityChange?: (change: GatewayPageChange) => void;
  invalidateRequests?: (change: GatewayPageChange) => void;
  ensureInitialData?: (change: GatewayPageChange) => void;
  onSnapshot?: (change: GatewayPageChange) => void;
  onPageActivation?: () => void;
};

export class GatewayPageBinding {
  private readonly lifecycle = createGatewayConnectionLifecycle({
    client: null,
    phase: "stopped",
  });
  private stopGateway: (() => void) | undefined;
  private stopActivation: Array<() => void> = [];
  private currentGateway: ApplicationContext["gateway"] | null = null;
  private currentSnapshot: ApplicationGatewaySnapshot | null = null;
  private currentClient: GatewayBrowserClient | null = null;
  private currentConnected = false;
  private currentPresentationKey: number | undefined;
  private hasBoundGateway = false;

  constructor(
    private readonly notify: () => void,
    private readonly options: GatewayPageBindingOptions,
  ) {}

  connect(source = this.options.getGateway()): void {
    if (this.options.onPageActivation) {
      this.stopActivation = [
        listen(document, "visibilitychange", this.options.onPageActivation),
        listen(globalThis, "focus", this.options.onPageActivation),
      ];
    }
    this.refresh(source);
  }

  refresh(source = this.options.getGateway()): void {
    const gateway = source ?? null;
    if (this.hasBoundGateway && gateway === this.currentGateway) {
      return;
    }
    this.stopGateway?.();
    this.stopGateway = undefined;
    const initial = !this.hasBoundGateway;
    const sourceChanged = this.hasBoundGateway && this.currentGateway !== gateway;
    this.hasBoundGateway = true;
    this.currentGateway = gateway;
    if (!gateway) {
      return;
    }
    this.applySnapshot(gateway.snapshot, { initial, sourceChanged });
    const stopReconnect = subscribeGatewayReconnect(gateway, () => this.refreshAfterReconnect());
    const stopSnapshots = gateway.subscribe((snapshot) => {
      if (this.currentGateway === gateway && this.options.getGateway() === gateway) {
        this.applySnapshot(snapshot, { initial: false, sourceChanged: false });
      }
    });
    this.stopGateway = () => {
      stopReconnect();
      stopSnapshots();
    };
  }

  get gateway(): ApplicationContext["gateway"] | null {
    return this.currentGateway;
  }

  get snapshot(): ApplicationGatewaySnapshot | null {
    return this.currentSnapshot;
  }

  get client(): GatewayBrowserClient | null {
    return this.currentClient;
  }

  get connected(): boolean {
    return this.currentConnected;
  }

  get epoch(): number {
    return this.lifecycle.epoch;
  }

  capture(): GatewayConnectionScope | null {
    return this.lifecycle.capture();
  }

  isCurrent(scope: GatewayConnectionScope): boolean {
    return this.lifecycle.isCurrent(scope);
  }

  invalidate(): void {
    this.lifecycle.invalidate();
  }

  isRouteDataCurrent(data: {
    gateway: ApplicationContext["gateway"];
    gatewaySnapshot: ApplicationGatewaySnapshot;
  }): boolean {
    const gateway = this.options.getGateway();
    if (!gateway || data.gateway !== gateway) {
      return false;
    }
    const current = gateway.snapshot;
    if (data.gatewaySnapshot === current) {
      return true;
    }
    return (
      data.gatewaySnapshot.phase === "connected" &&
      current.phase === "connected" &&
      data.gatewaySnapshot.client === current.client &&
      data.gatewaySnapshot.hello !== null &&
      data.gatewaySnapshot.hello === current.hello
    );
  }

  dispose(): void {
    this.stopActivation.forEach((stop) => stop());
    this.stopActivation = [];
    this.stopGateway?.();
    this.stopGateway = undefined;
    const previous = this.currentSnapshot;
    this.currentGateway = null;
    if (previous) {
      const stopped = { ...previous, client: null, phase: "stopped" } as const;
      const lifecycleChanged = this.lifecycle.transition(stopped);
      const clientChanged = this.currentClient !== null;
      const connectionChanged = this.currentConnected;
      this.currentSnapshot = null;
      this.currentClient = null;
      this.currentConnected = false;
      if (lifecycleChanged) {
        this.options.invalidateRequests?.({
          snapshot: stopped,
          initial: false,
          sourceChanged: false,
          clientChanged,
          connectionChanged,
          identityChanged: false,
          presentationChanged: false,
          becameConnected: false,
          becameAvailable: false,
        });
      }
    } else {
      this.lifecycle.invalidate();
    }
    this.notify();
  }

  private refreshAfterReconnect(): void {
    const snapshot = this.currentSnapshot;
    if (!snapshot || this.currentGateway !== this.options.getGateway()) {
      return;
    }
    this.lifecycle.invalidate();
    this.options.ensureInitialData?.({
      snapshot,
      initial: false,
      sourceChanged: false,
      clientChanged: false,
      connectionChanged: true,
      identityChanged: false,
      presentationChanged: false,
      becameConnected: true,
      becameAvailable: true,
    });
    this.notify();
  }

  private applySnapshot(
    snapshot: ApplicationGatewaySnapshot,
    binding: { initial: boolean; sourceChanged: boolean },
  ): void {
    const previousClient = this.currentClient;
    const previousConnected = this.currentConnected;
    const previousAvailable =
      this.currentSnapshot !== null && isGatewayAvailable(this.currentSnapshot);
    const nextConnected = snapshot.phase === "connected";
    const clientChanged = previousClient !== snapshot.client;
    const connectionChanged = previousConnected !== nextConnected;
    const presentationKey = this.currentGateway
      ? gatewayPresentationScope(this.currentGateway).key
      : undefined;
    const presentationChanged =
      binding.sourceChanged ||
      (this.currentPresentationKey !== undefined &&
        this.currentPresentationKey !== presentationKey);
    const identityChanged = !binding.initial && (clientChanged || presentationChanged);
    const lifecycleChanged = this.lifecycle.transition(snapshot);
    if (identityChanged && !lifecycleChanged) {
      this.lifecycle.invalidate();
    }
    this.currentSnapshot = snapshot;
    this.currentClient = snapshot.client;
    this.currentConnected = nextConnected;
    this.currentPresentationKey = presentationKey;
    const change: GatewayPageChange = {
      snapshot,
      initial: binding.initial,
      sourceChanged: binding.sourceChanged,
      clientChanged,
      connectionChanged,
      identityChanged,
      presentationChanged,
      becameConnected: nextConnected && !previousConnected,
      becameAvailable: isGatewayAvailable(snapshot) && !previousAvailable,
    };
    if (change.identityChanged) {
      this.options.onIdentityChange?.(change);
    }
    if (!binding.initial && (lifecycleChanged || identityChanged)) {
      this.options.invalidateRequests?.(change);
    }
    this.options.onSnapshot?.(change);
    if (nextConnected && (binding.initial || change.identityChanged || change.connectionChanged)) {
      this.options.ensureInitialData?.(change);
    }
    this.notify();
  }
}
