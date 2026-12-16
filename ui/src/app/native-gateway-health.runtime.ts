import type { ApplicationGateway } from "./gateway.ts";
import type { NativeGateway } from "./native-gateways.runtime.ts";

type NativeGatewaysWindow = Window & {
  __OPENCLAW_NATIVE_GATEWAY_HEALTH__?: {
    gatewayUrl: string;
    health: NativeGateway["health"];
    unreadSessions?: number;
  };
};

export type NativeGatewayHealth = {
  reportUnreadSessions(count: number): void;
  dispose(): void;
};

export function startNativeGatewayHealthReporting(
  gateway: ApplicationGateway,
): NativeGatewayHealth {
  // SAFETY: The native document owns these optional globals; this reporter writes the typed health value.
  const nativeWindow = window as NativeGatewaysWindow;
  let disposed = false;
  let client = gateway.snapshot.client;
  let user = gateway.snapshot.selfUser?.id;
  const publish = (health: NativeGateway["health"], unreadSessions?: number) => {
    const gatewayUrl = gateway.connection.gatewayUrl;
    const previous = nativeWindow["__OPENCLAW_NATIVE_GATEWAY_HEALTH__"];
    if (
      previous?.gatewayUrl === gatewayUrl &&
      previous.health === health &&
      previous.unreadSessions === unreadSessions
    ) {
      return;
    }
    nativeWindow["__OPENCLAW_NATIVE_GATEWAY_HEALTH__"] = { gatewayUrl, health, unreadSessions };
    window.dispatchEvent(new Event("openclaw:native-gateway-health-changed"));
  };
  const refresh = () => {
    const snapshot = gateway.snapshot;
    const previous = nativeWindow["__OPENCLAW_NATIVE_GATEWAY_HEALTH__"];
    const sameScope =
      client === snapshot.client &&
      user === snapshot.selfUser?.id &&
      previous?.gatewayUrl === gateway.connection.gatewayUrl;
    client = snapshot.client;
    user = snapshot.selfUser?.id;
    publish(
      snapshot.phase === "connected" ? "ok" : snapshot.lastError ? "error" : "unknown",
      snapshot.phase === "connected" && sameScope ? previous?.unreadSessions : undefined,
    );
  };
  const unsubscribe = gateway.subscribe(refresh);
  refresh();
  return {
    reportUnreadSessions(count) {
      if (!disposed && gateway.snapshot.phase === "connected") {
        publish("ok", count || undefined);
      }
    },
    dispose() {
      disposed = true;
      unsubscribe();
      publish("unknown");
    },
  };
}
