export const GATEWAY_RESTART_HANDOFF_PROTOCOL = "openclaw.gateway.restart-handoff";
export const GATEWAY_RESTART_HANDOFF_PROTOCOL_VERSION = 1;
const GATEWAY_RESTART_TRACE_HANDOFF_MAX_DURATION_MS = 10 * 60_000;

export type GatewayRestartTraceHandoff = {
  startedAt: number;
  lastAt: number;
};

export function normalizeRestartTraceHandoff(
  value: unknown,
  options?: { floor?: boolean; nowMs?: number },
): GatewayRestartTraceHandoff | undefined {
  // Handoff values can cross process boundaries; validate shape, monotonicity, and age.
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("startedAt" in value) ||
    !("lastAt" in value)
  ) {
    return undefined;
  }
  const { startedAt, lastAt } = value;
  if (
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    typeof lastAt !== "number" ||
    !Number.isFinite(lastAt) ||
    startedAt <= 0 ||
    lastAt < startedAt ||
    lastAt - startedAt > GATEWAY_RESTART_TRACE_HANDOFF_MAX_DURATION_MS
  ) {
    return undefined;
  }
  if (
    options?.nowMs !== undefined &&
    (startedAt > options.nowMs ||
      options.nowMs - startedAt > GATEWAY_RESTART_TRACE_HANDOFF_MAX_DURATION_MS)
  ) {
    return undefined;
  }
  return options?.floor
    ? {
        startedAt: Math.floor(startedAt),
        lastAt: Math.floor(lastAt),
      }
    : {
        startedAt,
        lastAt,
      };
}
