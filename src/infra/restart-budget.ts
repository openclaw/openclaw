import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS,
  GATEWAY_SHUTDOWN_RESERVE_MS,
  GATEWAY_SUPERVISOR_EXIT_MARGIN_MS,
} from "./gateway-shutdown-budget.js";
import type { GatewayRestartIntent } from "./restart-intent.js";

const DEFAULT_RESTART_DEFERRAL_TIMEOUT_MS = 300_000;

export function resolveGatewayRestartDeferralTimeoutMs(): number;
export function resolveGatewayRestartDeferralTimeoutMs(timeoutMs: unknown): number | undefined;
export function resolveGatewayRestartDeferralTimeoutMs(timeoutMs?: unknown): number | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return resolveTimeoutMs("infra.restart-deferral", DEFAULT_RESTART_DEFERRAL_TIMEOUT_MS);
  }
  return timeoutMs > 0 ? Math.floor(timeoutMs) : undefined;
}

export function resolveGatewayRestartDrainTimeoutMs(intent?: GatewayRestartIntent) {
  const reserveMs = GATEWAY_SHUTDOWN_RESERVE_MS + GATEWAY_SUPERVISOR_EXIT_MARGIN_MS;
  const waitMs =
    intent?.waitMs ??
    (intent?.force
      ? Math.max(
          0,
          resolveTimeoutMs("gateway.restart-replacement", GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS) -
            reserveMs,
        )
      : undefined);
  return intent?.force && waitMs === 0 ? 0 : resolveGatewayRestartDeferralTimeoutMs(waitMs);
}
