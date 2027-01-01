import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const CHANNEL_RECONNECT_GRACE_MS = 120_000;

type TransportSnapshot = {
  activeTransportRequest?: unknown;
  connected?: unknown;
  lifecycle?: unknown;
  mode?: unknown;
  lastStartAt?: unknown;
  lastConnectedAt?: unknown;
  lastDisconnect?: unknown;
  lastTransportActivityAt?: unknown;
};

export function resolveChannelReconnectWindow(snapshot: TransportSnapshot) {
  const at = isRecord(snapshot.lastDisconnect)
    ? asFiniteNumber(snapshot.lastDisconnect.at)
    : undefined;
  const lastStartAt = asFiniteNumber(snapshot.lastStartAt);
  if (at == null || (lastStartAt != null && at < lastStartAt)) {
    return undefined;
  }
  return { startedAt: at, deadlineAt: at + CHANNEL_RECONNECT_GRACE_MS };
}

export function hasActiveTransportRequest(
  snapshot: TransportSnapshot,
  policy: { now: number; channelConnectGraceMs: number; staleEventThresholdMs: number },
): boolean {
  const request = snapshot.activeTransportRequest;
  if (snapshot.mode === "webhook" || !isRecord(request)) {
    return false;
  }
  const startedAt = asFiniteNumber(request.startedAt);
  const deadlineAt = asFiniteNumber(request.deadlineAt);
  const lastStartAt = asFiniteNumber(snapshot.lastStartAt) ?? 0;
  if (
    startedAt == null ||
    deadlineAt == null ||
    startedAt < lastStartAt ||
    startedAt > policy.now ||
    policy.now >= deadlineAt
  ) {
    return false;
  }
  if (snapshot.connected === true) {
    const activityAt = asFiniteNumber(snapshot.lastTransportActivityAt);
    return (
      activityAt != null &&
      activityAt >= lastStartAt &&
      startedAt >= activityAt &&
      startedAt - activityAt <= policy.staleEventThresholdMs
    );
  }
  if (snapshot.connected === false && snapshot.lifecycle === "recovering") {
    const window = resolveChannelReconnectWindow(snapshot);
    return (
      window != null &&
      (asFiniteNumber(snapshot.lastConnectedAt) ?? 0) <= window.startedAt &&
      startedAt >= window.startedAt &&
      startedAt < window.deadlineAt
    );
  }
  return (
    snapshot.lifecycle === "starting" &&
    snapshot.lastConnectedAt == null &&
    startedAt - lastStartAt < policy.channelConnectGraceMs
  );
}
