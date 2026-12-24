import {
  resolveIntegerOption,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import type { GatewayAuthRateLimitConfig } from "../config/types.gateway.js";
import type { GatewayScheduledJob, GatewayScheduler } from "../infra/gateway-scheduler.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { isLoopbackAddress, resolveClientIp } from "./net.js";

export interface RateLimitConfig extends GatewayAuthRateLimitConfig {
  pruneIntervalMs?: number;
  maxEntries?: number;
}

export const AUTH_RATE_LIMIT_SCOPE_DEFAULT = "default";
export const AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET = "shared-secret";
export const AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN = "device-token";
export const AUTH_RATE_LIMIT_SCOPE_NODE_PAIRING = "node-pairing";
export const AUTH_RATE_LIMIT_SCOPE_NODE_REAPPROVAL = "node-reapproval";
export const AUTH_RATE_LIMIT_SCOPE_BOOTSTRAP_TOKEN = "bootstrap-token";
export const AUTH_RATE_LIMIT_SCOPE_DEVICE_JOIN = "device-join";
export const AUTH_RATE_LIMIT_SCOPE_BROWSER_PAIR = "browser-pair";
export const AUTH_RATE_LIMIT_SCOPE_BROWSER_PAIR_COLLECT = "browser-pair-collect";
export const AUTH_RATE_LIMIT_SCOPE_WATCH_CHALLENGE = "watch-challenge";
export const AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION = "worker-admission";
export const AUTH_RATE_LIMIT_SCOPE_WORKER_TRANSFER = "worker-transfer";
export const AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH = "hook-auth";
const BROWSER_ORIGIN_RATE_LIMIT_KEY_PREFIX = "browser-origin:";
const IDENTITY_RATE_LIMIT_KEY_PREFIX = "identity:";

interface RateLimitEntry {
  attempts: number[];
  lockedUntil?: number;
}

interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface AuthRateLimiter {
  check(ip: string | undefined, scope?: string): RateLimitCheckResult;
  recordFailure(ip: string | undefined, scope?: string): void;
  recordFailureAndDelay(ip: string | undefined, scope?: string): Promise<void>;
  reset(ip: string | undefined, scope?: string): void;
  size(): number;
  prune(): void;
  dispose(): void;
}

const authRateLimiterExemptionChecks = new WeakMap<
  AuthRateLimiter,
  (ip: string | undefined) => boolean
>();

export function isAuthRateLimitClientExempt(
  limiter: AuthRateLimiter,
  ip: string | undefined,
): boolean {
  return authRateLimiterExemptionChecks.get(limiter)?.(ip) ?? false;
}

const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_LOCKOUT_MS = 300_000;
const PRUNE_INTERVAL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const LOOPBACK_FAILURE_DELAY_BASE_MS = 250;
const LOOPBACK_FAILURE_DELAY_MAX_MS = 5_000;
const LOOPBACK_FAILURE_HISTORY_LIMIT =
  Math.ceil(Math.log2(LOOPBACK_FAILURE_DELAY_MAX_MS / LOOPBACK_FAILURE_DELAY_BASE_MS)) + 1;

export function normalizeRateLimitClientIp(ip: string | undefined): string {
  if (
    typeof ip === "string" &&
    (ip.startsWith(BROWSER_ORIGIN_RATE_LIMIT_KEY_PREFIX) ||
      ip.startsWith(IDENTITY_RATE_LIMIT_KEY_PREFIX))
  ) {
    return ip;
  }
  return resolveClientIp({ remoteAddr: ip }) ?? "unknown";
}

export function buildRateLimitIdentityKey(namespace: string, identity: string): string {
  return `${IDENTITY_RATE_LIMIT_KEY_PREFIX}${namespace}:${identity}`;
}

function resolvePruneIntervalMs(value: number | undefined): number {
  if (value === undefined) {
    return PRUNE_INTERVAL_MS;
  }
  if (Number.isFinite(value) && value <= 0) {
    return 0;
  }
  return resolveTimerTimeoutMs(value, PRUNE_INTERVAL_MS);
}

export function resolveAuthRateLimitPolicy(config?: GatewayAuthRateLimitConfig) {
  return {
    maxAttempts: config?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    windowMs: resolveTimerTimeoutMs(config?.windowMs, DEFAULT_WINDOW_MS, 0),
    lockoutMs: resolveTimerTimeoutMs(config?.lockoutMs, DEFAULT_LOCKOUT_MS, 0),
    exemptLoopback: config?.exemptLoopback ?? true,
  };
}

export function createGatewayAuthRateLimiter(
  config: RateLimitConfig | undefined,
  { scheduler, id = "auth-rate-limit" }: { scheduler: GatewayScheduler; id?: string },
): AuthRateLimiter & {
  updateConfig: (config?: GatewayAuthRateLimitConfig) => void;
} {
  let policy = resolveAuthRateLimitPolicy(config);
  const pruneIntervalMs = resolvePruneIntervalMs(config?.pruneIntervalMs);
  const maxEntries = resolveIntegerOption(config?.maxEntries, DEFAULT_MAX_ENTRIES, { min: 1 });

  const entries = new Map<string, RateLimitEntry>();
  const loopbackPenaltyWaiters = new Map<
    string,
    Deferred & { deadline: number; timer: ReturnType<typeof setTimeout> }
  >();
  let overflowLockedUntil: number | undefined;
  let disposed = false;

  let pruneJob: GatewayScheduledJob | undefined;

  function updatePruneJob(): void {
    if (entries.size === 0) {
      pruneJob?.cancel();
      pruneJob = undefined;
    } else if (!pruneJob && pruneIntervalMs > 0 && !disposed) {
      pruneJob = scheduler.schedule({
        id: `${id}:prune`,
        atMs: scheduler.now() + pruneIntervalMs,
        everyMs: pruneIntervalMs,
        run: prune,
      });
    }
  }

  function resolveKey(
    rawIp: string | undefined,
    rawScope: string | undefined,
  ): {
    key: string;
    ip: string;
  } {
    const ip = normalizeRateLimitClientIp(rawIp);
    const scope = rawScope?.trim() || AUTH_RATE_LIMIT_SCOPE_DEFAULT;
    return { key: `${scope}:${ip}`, ip };
  }

  function isExempt(ip: string): boolean {
    return policy.exemptLoopback && isLoopbackAddress(ip);
  }

  function refreshEntry(entry: RateLimitEntry, now: number): void {
    if (entry.lockedUntil && now >= entry.lockedUntil) {
      entry.lockedUntil = undefined;
      entry.attempts = [];
    }
    const cutoff = now - policy.windowMs;
    entry.attempts = entry.attempts.filter((ts) => ts > cutoff);
  }

  function check(rawIp: string | undefined, rawScope?: string): RateLimitCheckResult {
    const { key, ip } = resolveKey(rawIp, rawScope);
    if (isExempt(ip)) {
      return { allowed: true, remaining: policy.maxAttempts, retryAfterMs: 0 };
    }

    const now = scheduler.now();
    const entry = entries.get(key);

    if (!entry) {
      const overflowLock = checkOverflowLock(now);
      if (overflowLock) {
        return overflowLock;
      }
      return { allowed: true, remaining: policy.maxAttempts, retryAfterMs: 0 };
    }

    refreshEntry(entry, now);
    if (!entry.lockedUntil && entry.attempts.length >= policy.maxAttempts) {
      entry.lockedUntil = now + policy.lockoutMs;
    }
    if (entry.lockedUntil && now < entry.lockedUntil) {
      return { allowed: false, remaining: 0, retryAfterMs: entry.lockedUntil - now };
    }
    const remaining = Math.max(0, policy.maxAttempts - entry.attempts.length);
    return { allowed: remaining > 0, remaining, retryAfterMs: 0 };
  }

  function recordFailure(rawIp: string | undefined, rawScope?: string): void {
    const { key, ip } = resolveKey(rawIp, rawScope);
    const exempt = isExempt(ip);

    const now = scheduler.now();
    let entry = entries.get(key);

    if (!entry) {
      if (!enforceMaxEntries(now)) {
        overflowLockedUntil = Math.max(overflowLockedUntil ?? 0, now + policy.lockoutMs);
        return;
      }
      entry = { attempts: [] };
      entries.set(key, entry);
    }

    if (!exempt && entry.lockedUntil && now < entry.lockedUntil) {
      return;
    }

    refreshEntry(entry, now);
    entry.attempts.push(now);

    if (exempt && entry.attempts.length > LOOPBACK_FAILURE_HISTORY_LIMIT) {
      entry.attempts.splice(0, entry.attempts.length - LOOPBACK_FAILURE_HISTORY_LIMIT);
    } else if (!exempt && entry.attempts.length >= policy.maxAttempts) {
      entry.lockedUntil = now + policy.lockoutMs;
    }
    updatePruneJob();
  }

  function recordFailureAndDelay(rawIp: string | undefined, rawScope?: string): Promise<void> {
    if (disposed) {
      return Promise.resolve();
    }
    const { key, ip } = resolveKey(rawIp, rawScope);
    recordFailure(rawIp, rawScope);
    if (!isExempt(ip)) {
      return Promise.resolve();
    }

    const failureCount = entries.get(key)?.attempts.length ?? 1;
    const penaltyMs = Math.min(
      LOOPBACK_FAILURE_DELAY_BASE_MS * 2 ** Math.min(failureCount - 1, 30),
      LOOPBACK_FAILURE_DELAY_MAX_MS,
    );
    const deadline = scheduler.now() + penaltyMs;
    let waiters = loopbackPenaltyWaiters.get(key);
    if (!waiters) {
      waiters = {
        ...createDeferredCore(),
        deadline,
        timer: scheduleRelease(key, deadline),
      };
      loopbackPenaltyWaiters.set(key, waiters);
    } else if (deadline > waiters.deadline) {
      waiters.deadline = deadline;
      clearTimeout(waiters.timer);
      waiters.timer = scheduleRelease(key, deadline);
    }
    return waiters.promise;
  }

  function scheduleRelease(key: string, deadline: number): ReturnType<typeof setTimeout> {
    return setTimeout(
      () => releaseLoopbackWaiters(key),
      Math.max(0, deadline - scheduler.now()),
    ).unref();
  }

  function releaseLoopbackWaiters(key: string): void {
    const waiters = loopbackPenaltyWaiters.get(key);
    if (!waiters) {
      return;
    }
    loopbackPenaltyWaiters.delete(key);
    clearTimeout(waiters.timer);
    waiters.resolve();
  }

  function reset(rawIp: string | undefined, rawScope?: string): void {
    const { key } = resolveKey(rawIp, rawScope);
    entries.delete(key);
    updatePruneJob();
  }

  function pruneExpiredEntries(now: number): void {
    for (const [key, entry] of entries) {
      if (entry.lockedUntil && now < entry.lockedUntil) {
        continue;
      }
      refreshEntry(entry, now);
      if (entry.attempts.length === 0) {
        entries.delete(key);
      }
    }
    updatePruneJob();
  }

  function checkOverflowLock(now: number): RateLimitCheckResult | undefined {
    if (!overflowLockedUntil) {
      return undefined;
    }
    if (now >= overflowLockedUntil) {
      overflowLockedUntil = undefined;
      return undefined;
    }
    if (entries.size >= maxEntries) {
      pruneExpiredEntries(now);
    }
    if (entries.size < maxEntries) {
      overflowLockedUntil = undefined;
      return undefined;
    }
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: overflowLockedUntil - now,
    };
  }

  function enforceMaxEntries(now: number): boolean {
    if (entries.size < maxEntries) {
      return true;
    }

    pruneExpiredEntries(now);
    if (entries.size < maxEntries) {
      return true;
    }

    for (const [entryKey, entry] of entries) {
      if (!entry.lockedUntil || now >= entry.lockedUntil) {
        entries.delete(entryKey);
        return true;
      }
    }
    return false;
  }

  function prune(): void {
    pruneExpiredEntries(scheduler.now());
  }

  function size(): number {
    return entries.size;
  }

  function dispose(): void {
    disposed = true;
    pruneJob?.cancel();
    pruneJob = undefined;
    entries.clear();
    overflowLockedUntil = undefined;
    for (const key of loopbackPenaltyWaiters.keys()) {
      releaseLoopbackWaiters(key);
    }
  }

  const limiter = {
    check,
    recordFailure,
    recordFailureAndDelay,
    reset,
    size,
    prune,
    dispose,
    updateConfig: (next?: GatewayAuthRateLimitConfig) => {
      policy = resolveAuthRateLimitPolicy(next);
    },
  };
  authRateLimiterExemptionChecks.set(limiter, (rawIp) =>
    isExempt(normalizeRateLimitClientIp(rawIp)),
  );
  return limiter;
}
