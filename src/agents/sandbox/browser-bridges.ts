import { type BrowserBridge, stopBrowserBridgeServer } from "../../plugin-sdk/browser-bridge.js";

export type CachedBrowserBridge = {
  bridge: BrowserBridge;
  containerName: string;
  authToken?: string;
  authPassword?: string;
};

export const BROWSER_BRIDGES = new Map<string, CachedBrowserBridge>();

export async function stopCachedBrowserBridge(
  sessionKey: string,
  expected: CachedBrowserBridge,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  if (BROWSER_BRIDGES.get(sessionKey) !== expected) {
    return;
  }
  await stopBrowserBridgeServer(expected.bridge.server);
  assertCurrent?.();
  if (BROWSER_BRIDGES.get(sessionKey) === expected) {
    BROWSER_BRIDGES.delete(sessionKey);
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
