import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";

export type GatewayStatus =
  | "connecting"
  | "starting"
  | "restarting"
  | "suspending"
  | "suspended"
  | "reconnecting"
  | "restoring"
  | "reload-required"
  | "offline";

export function isGatewayConnectionAttemptPending(
  snapshot: Pick<ApplicationGatewaySnapshot, "phase" | "reconnectAt">,
): boolean {
  return (
    (snapshot.phase === "connecting" || snapshot.phase === "reconnecting") &&
    snapshot.reconnectAt === undefined
  );
}

export type GatewayStatusSnapshot = Pick<
  ApplicationGatewaySnapshot,
  "phase" | "offlineStable" | "restartPending" | "suspensionPhase"
> & {
  client: Pick<GatewayBrowserClient, "recoveryScopeReady"> | null;
};

export function resolveGatewayStatus(
  snapshot: GatewayStatusSnapshot,
  {
    refreshRequired,
    historyRecovering,
    syncingCachedChat,
  }: {
    refreshRequired?: boolean;
    historyRecovering?: boolean;
    syncingCachedChat?: boolean;
  } = {},
): GatewayStatus | null {
  if (refreshRequired || snapshot.phase === "reload-required") {
    return "reload-required";
  }
  if (snapshot.restartPending) {
    return "restarting";
  }
  if (snapshot.suspensionPhase === "preparing" || snapshot.suspensionPhase === "draining") {
    return "suspending";
  }
  if (snapshot.suspensionPhase === "prepared") {
    return "suspended";
  }
  if (snapshot.phase === "connecting") {
    return snapshot.offlineStable && !syncingCachedChat ? "connecting" : null;
  }
  if (snapshot.phase === "starting") {
    return "starting";
  }
  if (snapshot.phase === "connected") {
    return historyRecovering ||
      (!syncingCachedChat && snapshot.client?.recoveryScopeReady === false)
      ? "restoring"
      : null;
  }
  if (snapshot.offlineStable) {
    return snapshot.phase === "reconnecting" ? "reconnecting" : "offline";
  }
  return null;
}
