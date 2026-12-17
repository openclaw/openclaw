import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import type { GatewayClient } from "./server-methods/types.js";

export const CONTROL_PLANE_RATE_LIMIT_MAX_REQUESTS = 30;
export const CONTROL_PLANE_RATE_LIMIT_WINDOW_MS = 60_000;
const CONTROL_PLANE_BUCKET_MAX_STALE_MS = 5 * 60_000;
const CONTROL_PLANE_BUCKET_MAX_ENTRIES = 10_000;

type Bucket = {
  count: number;
  windowStartMs: number;
};

const controlPlaneBuckets = new Map<string, Bucket>();

function resolveControlPlaneRateLimitKey(client: GatewayClient | null): string {
  const deviceId = normalizeOptionalString(client?.connect?.device?.id) ?? "unknown-device";
  const clientIp = normalizeOptionalString(client?.clientIp) ?? "unknown-ip";
  if (deviceId === "unknown-device" && clientIp === "unknown-ip") {
    const connId = normalizeOptionalString(client?.connId);
    if (connId) {
      return `${deviceId}|${clientIp}|conn=${connId}`;
    }
  }
  return `${deviceId}|${clientIp}`;
}

export function consumeControlPlaneWriteBudget(params: {
  client: GatewayClient | null;
  method: string;
  nowMs?: number;
}): {
  allowed: boolean;
  retryAfterMs: number;
  key: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const key = `${params.method}|${resolveControlPlaneRateLimitKey(params.client)}`;
  let bucket = controlPlaneBuckets.get(key);

  if (!bucket || nowMs - bucket.windowStartMs >= CONTROL_PLANE_RATE_LIMIT_WINDOW_MS) {
    if (
      !controlPlaneBuckets.has(key) &&
      controlPlaneBuckets.size >= CONTROL_PLANE_BUCKET_MAX_ENTRIES
    ) {
      pruneMapToMaxSize(controlPlaneBuckets, CONTROL_PLANE_BUCKET_MAX_ENTRIES - 1);
    }
    bucket = {
      count: 0,
      windowStartMs: nowMs,
    };
    controlPlaneBuckets.set(key, bucket);
  }

  if (bucket.count >= CONTROL_PLANE_RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterMs = Math.max(
      0,
      bucket.windowStartMs + CONTROL_PLANE_RATE_LIMIT_WINDOW_MS - nowMs,
    );
    return {
      allowed: false,
      retryAfterMs,
      key,
    };
  }

  bucket.count += 1;
  return {
    allowed: true,
    retryAfterMs: 0,
    key,
  };
}

export function pruneStaleControlPlaneBuckets(nowMs = Date.now()): number {
  let pruned = 0;
  for (const [key, bucket] of controlPlaneBuckets) {
    if (nowMs - bucket.windowStartMs > CONTROL_PLANE_BUCKET_MAX_STALE_MS) {
      controlPlaneBuckets.delete(key);
      pruned += 1;
    }
  }
  return pruned;
}
