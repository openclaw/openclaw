import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function hasActiveTransportRequest(
  snapshot: {
    activeTransportRequest?: unknown;
    connected?: unknown;
    lifecycle?: unknown;
    lastStartAt?: unknown;
    lastConnectedAt?: unknown;
    lastTransportActivityAt?: unknown;
  },
  policy: { now: number; channelConnectGraceMs: number; staleEventThresholdMs: number },
): boolean {
  const request = snapshot.activeTransportRequest;
  if (!isRecord(request)) {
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
  return (
    snapshot.lifecycle === "starting" &&
    snapshot.lastConnectedAt == null &&
    startedAt - lastStartAt < policy.channelConnectGraceMs
  );
}
