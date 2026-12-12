import type { Server } from "node:http";
import type { ResolvedBrowserConfig } from "./browser-types.js";
import { loadActivatedBundledPluginPublicSurfaceModule } from "./facade-runtime.js";

/** Running browser bridge server state returned to plugin callers. */
export type BrowserBridge = {
  server: Server;
  port: number;
  baseUrl: string;
  state: {
    resolved: ResolvedBrowserConfig;
  };
};

type BrowserBridgeFacadeModule = {
  startBrowserBridgeServer(params: {
    resolved: ResolvedBrowserConfig;
    host?: string;
    port?: number;
    authToken?: string;
    authPassword?: string;
    onEnsureAttachTarget?: (profile: unknown) => Promise<void>;
    resolveSandboxNoVncToken?: (token: string) => { noVncPort: number; password?: string } | null;
  }): Promise<BrowserBridge>;
  stopBrowserBridgeServer(server: Server): Promise<void>;
};

const activeBridgeStoppers = new WeakMap<
  Server,
  BrowserBridgeFacadeModule["stopBrowserBridgeServer"]
>();

function loadFacadeModule(): Promise<BrowserBridgeFacadeModule> {
  return loadActivatedBundledPluginPublicSurfaceModule<BrowserBridgeFacadeModule>({
    dirName: "browser",
    artifactBasename: "bridge-api.js",
  });
}

/** Starts the browser bridge runtime from the activated browser plugin facade. */
export async function startBrowserBridgeServer(
  params: Parameters<BrowserBridgeFacadeModule["startBrowserBridgeServer"]>[0],
): Promise<BrowserBridge> {
  const facade = await loadFacadeModule();
  const bridge = await facade.startBrowserBridgeServer(params);
  activeBridgeStoppers.set(bridge.server, facade.stopBrowserBridgeServer);
  return bridge;
}

/** Stops a browser bridge server previously returned by startBrowserBridgeServer. */
export async function stopBrowserBridgeServer(server: Server): Promise<void> {
  const stop = activeBridgeStoppers.get(server);
  if (stop) {
    await stop(server);
    activeBridgeStoppers.delete(server);
    return;
  }
  await (await loadFacadeModule()).stopBrowserBridgeServer(server);
}
