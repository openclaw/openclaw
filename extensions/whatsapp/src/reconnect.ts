import { randomUUID } from "node:crypto";
import {
  computeBackoff,
  sleepWithAbort,
  type BackoffPolicy,
} from "openclaw/plugin-sdk/runtime-env";
import { clamp } from "openclaw/plugin-sdk/text-utility-runtime";

export type ReconnectPolicy = BackoffPolicy & {
  maxAttempts: number;
};

const DEFAULT_HEARTBEAT_SECONDS = 60;
export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  initialMs: 2_000,
  maxMs: 30_000,
  factor: 1.8,
  jitter: 0.25,
  maxAttempts: 12,
};

export function resolveHeartbeatSeconds(overrideSeconds?: number): number {
  if (typeof overrideSeconds === "number" && overrideSeconds > 0) {
    return overrideSeconds;
  }
  return DEFAULT_HEARTBEAT_SECONDS;
}

export function resolveReconnectPolicy(overrides?: Partial<ReconnectPolicy>): ReconnectPolicy {
  const merged: ReconnectPolicy = {
    ...DEFAULT_RECONNECT_POLICY,
    ...overrides,
  };

  merged.initialMs = Math.max(250, merged.initialMs);
  merged.maxMs = Math.max(merged.initialMs, merged.maxMs);
  merged.factor = clamp(merged.factor, 1.1, 10);
  merged.jitter = clamp(merged.jitter, 0, 1);
  merged.maxAttempts = Math.max(0, Math.floor(merged.maxAttempts));
  return merged;
}

// WhatsApp closes clients whose advertised Web version it has retired with status 405.
// Each new socket re-reads the live Web version, so a later attempt can connect even after
// the retry budget is spent; keep retrying slowly instead of stopping for good.
const CLIENT_VERSION_REJECTED_STATUS = 405;
const CLIENT_VERSION_REJECTED_RETRY_MS = 5 * 60_000;

/** Wait before the next reconnect attempt, or null once the attempt budget is spent. */
export function resolveReconnectDelayMs(
  policy: ReconnectPolicy,
  attempts: number,
  statusCode?: number,
): number | null {
  if (policy.maxAttempts <= 0 || attempts < policy.maxAttempts) {
    return computeBackoff(policy, attempts);
  }
  if (statusCode === CLIENT_VERSION_REJECTED_STATUS) {
    return Math.max(policy.maxMs, CLIENT_VERSION_REJECTED_RETRY_MS);
  }
  return null;
}

export { computeBackoff, sleepWithAbort };

export function newConnectionId() {
  return randomUUID();
}
