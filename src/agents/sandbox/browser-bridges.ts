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
  if (BROWSER_BRIDGES.get(key) === expected) {
    BROWSER_BRIDGES.delete(key);
  }
  assertCurrent?.();
}

export async function stopCachedBrowserBridgesForContainer(
  containerName: string,
  assertCurrent?: () => void,
): Promise<void> {
  for (;;) {
    assertCurrent?.();
    const match = [...BROWSER_BRIDGES].find(([, cached]) => cached.containerName === containerName);
    if (!match) {
      return;
    }
    await stopCachedBrowserBridge(match[0], match[1], assertCurrent);
  }
}
