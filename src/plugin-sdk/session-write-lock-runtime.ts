import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

const getDefaultSessionWriteLockAcquireTimeoutMs = () =>
  resolveTimeoutMs("plugin-sdk.session-write-lock.acquire", 60_000);
const DEFAULT_SESSION_WRITE_LOCK_STALE_MS = 30 * 60 * 1000;
const DEFAULT_SESSION_WRITE_LOCK_MAX_HOLD_MS = 5 * 60 * 1000;

/**
 * @deprecated Session write leases were removed. Drop this timeout config type.
 * Use the session lane and durable writer claim with its transaction fence.
 */
export type SessionWriteLockAcquireTimeoutConfig = OpenClawConfig;

type LockParams = {
  sessionFile: string;
  timeoutMs?: number;
  staleMs?: number;
  maxHoldMs?: number;
  signal?: AbortSignal;
} & (
  | { targetKind: "session-key"; allowReentrant?: boolean; reentrantOwner?: never }
  | { targetKind?: "file"; reentrantOwner?: string; allowReentrant?: never }
);

/**
 * @deprecated This helper only returns historical defaults. Session writes use the
 * session lane and durable writer claim with its transaction fence.
 */
export function resolveSessionWriteLockAcquireTimeoutMs(
  _config?: SessionWriteLockAcquireTimeoutConfig,
  _env?: NodeJS.ProcessEnv,
): number {
  return getDefaultSessionWriteLockAcquireTimeoutMs();
}

/**
 * @deprecated This helper only returns historical defaults. Session writes use the
 * session lane and durable writer claim with its transaction fence.
 */
export function resolveSessionWriteLockOptions(
  _config?: SessionWriteLockAcquireTimeoutConfig,
  _params: { env?: NodeJS.ProcessEnv; maxHoldMsFallback?: number } = {},
): { timeoutMs: number; staleMs: number; maxHoldMs: number } {
  return {
    timeoutMs: getDefaultSessionWriteLockAcquireTimeoutMs(),
    staleMs: DEFAULT_SESSION_WRITE_LOCK_STALE_MS,
    maxHoldMs: DEFAULT_SESSION_WRITE_LOCK_MAX_HOLD_MS,
  };
}

/**
 * @deprecated This handle provides no mutual exclusion. Use the session lane
 * and durable writer claim with its transaction fence.
 */
export async function acquireSessionWriteLock(
  _params: LockParams,
): Promise<{ assertOwned: () => void; release: () => Promise<void> }> {
  return {
    assertOwned: () => undefined,
    release: async () => undefined,
  };
}
