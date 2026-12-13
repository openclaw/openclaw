import {
  fetchConfiguredLocalOriginWithSsrFGuard,
  fetchWithSsrFGuard,
  type GuardedFetchOptions,
  type GuardedFetchResult,
} from "../infra/net/fetch-guard.js";
import { PinnedDispatcherPool } from "../infra/net/pinned-dispatcher-pool.js";
import { setProviderTransportDispatcherPoolActive } from "./provider-runtime-lifecycle.js";

let activePool: PinnedDispatcherPool | undefined;

export function fetchWithProviderHttpGuard(
  options: Omit<GuardedFetchOptions, "dispatcherPool">,
): Promise<GuardedFetchResult> {
  return fetchWithSsrFGuard({
    ...options,
    outboundHttpFamily: options.outboundHttpFamily ?? "provider",
    dispatcherPool: getProviderTransportDispatcherPool(),
  });
}

export function fetchWithConfiguredLocalProviderHttpGuard(
  options: Omit<Parameters<typeof fetchConfiguredLocalOriginWithSsrFGuard>[0], "dispatcherPool">,
): Promise<GuardedFetchResult> {
  return fetchConfiguredLocalOriginWithSsrFGuard({
    ...options,
    dispatcherPool: getProviderTransportDispatcherPool(),
  });
}

function getProviderTransportDispatcherPool(): PinnedDispatcherPool {
  if (!activePool) {
    activePool = new PinnedDispatcherPool();
    setProviderTransportDispatcherPoolActive(true);
  }
  return activePool;
}

export async function closeProviderTransportDispatcherPool(): Promise<void> {
  const pool = activePool;
  if (pool) {
    await pool.closeAll();
    if (activePool === pool) {
      activePool = undefined;
      setProviderTransportDispatcherPoolActive(false);
    }
  }
}
