import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";

const DEFAULT_RECONNECT_GRACE_MS = 120_000;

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

function activeRequestStart(snapshot: TransportSnapshot, lastStartAt: number, now: number) {
  const request = snapshot.activeTransportRequest;
  if (snapshot.mode === "webhook" || !isRecord(request)) {
    return undefined;
  }
  const startedAt = asFiniteNumber(request.startedAt);
  const deadlineAt = asFiniteNumber(request.deadlineAt);
  if (
    startedAt == null ||
    deadlineAt == null ||
    startedAt < lastStartAt ||
    startedAt > now ||
    now >= deadlineAt
  ) {
    return undefined;
  }
  return startedAt;
}

export function resolveChannelTransportAllowance(
  snapshot: TransportSnapshot,
  policy: { now: number; channelConnectGraceMs: number; staleEventThresholdMs: number },
): "healthy" | "startup-connect-grace" | "reconnect-grace" | undefined {
  const lastStartAt = asFiniteNumber(snapshot.lastStartAt) ?? 0;
  const startedAt = activeRequestStart(snapshot, lastStartAt, policy.now);
  if (snapshot.connected === true) {
    const activityAt = asFiniteNumber(snapshot.lastTransportActivityAt);
    return startedAt != null &&
      activityAt != null &&
      activityAt >= lastStartAt &&
      startedAt >= activityAt &&
      startedAt - activityAt <= policy.staleEventThresholdMs
      ? "healthy"
      : undefined;
  }
  if (
    startedAt != null &&
    startedAt - lastStartAt < policy.channelConnectGraceMs &&
    snapshot.lifecycle === "starting" &&
    snapshot.lastConnectedAt == null
  ) {
    return "startup-connect-grace";
  }
  if (snapshot.connected !== false || !isRecord(snapshot.lastDisconnect)) {
    return undefined;
  }
  const at = asFiniteNumber(snapshot.lastDisconnect.at);
  if (at == null || at < lastStartAt) {
    return undefined;
  }
  const lastConnectedAt = asFiniteNumber(snapshot.lastConnectedAt);
  const firstPollingRecovery =
    snapshot.mode === "polling" &&
    snapshot.lifecycle === "recovering" &&
    (lastConnectedAt == null || lastConnectedAt < lastStartAt);
  const reconnectGraceMs = resolveTimeoutMs(
    "gateway.channel-health.channel-reconnect-grace",
    DEFAULT_RECONNECT_GRACE_MS,
  );
  const deadlineAt =
    at +
    (firstPollingRecovery
      ? Math.min(reconnectGraceMs, DEFAULT_RECONNECT_GRACE_MS)
      : reconnectGraceMs);
  const admitted =
    snapshot.lifecycle === "recovering" &&
    startedAt != null &&
    (lastConnectedAt ?? 0) <= at &&
    startedAt >= at &&
    startedAt < deadlineAt;
  return policy.now < deadlineAt || admitted ? "reconnect-grace" : undefined;
}
