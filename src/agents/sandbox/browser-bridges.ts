/**
 * In-process browser bridge registry keyed by turn lifetime or sandbox scope.
 *
 * The prune path uses this table to stop bridge servers when backing containers expire.
 */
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

/** Stop and remove only the cached bridge instance the caller inspected. */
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

/** Drain every cached bridge that still owns one sandbox container. */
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
