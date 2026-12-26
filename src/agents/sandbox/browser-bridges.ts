import { type BrowserBridge, stopBrowserBridgeServer } from "../../plugin-sdk/browser-bridge.js";

export type CachedBrowserBridge = {
  bridge: BrowserBridge;
  scopeKey: string;
  containerName: string;
  authToken?: string;
  authPassword?: string;
};

export type BrowserBridgeKey = string | DisposableStack;

export const BROWSER_BRIDGES = new Map<BrowserBridgeKey, CachedBrowserBridge>();

export async function stopCachedBrowserBridge(
  key: BrowserBridgeKey,
  expected: CachedBrowserBridge,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  if (BROWSER_BRIDGES.get(key) !== expected) {
    return;
  }
  await stopBrowserBridgeServer(expected.bridge.server);
  assertCurrent?.();
  if (BROWSER_BRIDGES.get(key) === expected) {
    BROWSER_BRIDGES.delete(key);
  }
}

export async function stopCachedBrowserBridgesForContainer(
  containerName: string,
  assertCurrent?: () => void,
): Promise<void> {
  for (;;) {
    const match = [...BROWSER_BRIDGES].find(([, cached]) => cached.containerName === containerName);
    if (!match) {
      return;
    }
    await stopCachedBrowserBridge(match[0], match[1], assertCurrent);
  }
}

/** Stop and remove every cached sandbox browser bridge without touching backing containers. */
export async function stopAllCachedBrowserBridges(): Promise<void> {
  const snapshot = [...BROWSER_BRIDGES];
  if (snapshot.length === 0) {
    return;
  }
  const results = await Promise.allSettled(
    snapshot.map(([sessionKey, cached]) => stopCachedBrowserBridge(sessionKey, cached)),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Failed to stop cached sandbox browser bridges", {
      cause: failures[0],
    });
  }
}
